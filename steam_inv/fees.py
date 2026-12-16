"""Steam Community Market fee math, modelled on Steam's own wallet script.

The public market pages (and ``priceoverview``) quote the *buyer* price: the
amount a buyer pays, which already includes the Steam transaction fee and the
game publisher fee.  A seller never receives that full number.  Listing via
``market/sellitem`` also takes the *buyer* price as its ``price`` argument.

Confusing these two is the single most common source of "the sell price is
wrong" reports: showing the buyer price as "estimated income" overstates the
payout by ~15%.

Ported from the official inventory script shipped with Steam Inventory Helper
(``js/steam/economy_common.js``: ``CalculateFeeAmount`` and
``CalculateAmountToSendForDesiredReceivedAmount``), keeping Steam's exact
rounding: each fee is floored to whole minor units and each has a minimum of
one minor unit.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Dict, Optional


# Steam's published defaults: 5% transaction fee (min 1 minor unit) plus a
# 0-10% publisher fee (CS2 / Dota 2 / TF2 are all 10%).  Used only when the
# live wallet config cannot be read from the market page.
DEFAULT_FEE_PERCENT = 0.05
DEFAULT_PUBLISHER_FEE = 0.10
DEFAULT_MINIMUM_FEE = 1
DEFAULT_FEE_BASE = 0

# Steam's December 2025 market rule change: for these currencies fee amounts
# are rounded (not floored), and the minimum fee is $0.01 equivalent.  The
# logged-in wallet in this project is UAH (code 18), which is on this list —
# using the old floor rule here is a direct cause of wrong prices.
# Source: Steam Economy Enhancer / Steam community announcements.
CURRENCY_CODES_TO_ROUND = {
    "JPY", "IDR", "UAH", "CLP", "COP", "TWD", "KZT", "CRC", "UYU", "KRW", "VND",
}
# Steam currency id -> code (only the round-affected ones needed here).
CURRENCY_ID_TO_CODE = {
    1: "USD", 2: "GBP", 3: "EUR", 4: "CHF", 5: "RUB", 8: "JPY", 18: "UAH",
    23: "CNY", 28: "BRL", 34: "ARS", 37: "KZT", 41: "KRW", 43: "JPY",
}


def currency_uses_round(currency: Any) -> bool:
    """Whether ``currency`` (code str or Steam id) uses round for fees."""
    if isinstance(currency, str):
        return currency.upper() in CURRENCY_CODES_TO_ROUND
    try:
        return CURRENCY_ID_TO_CODE.get(int(currency), "") in CURRENCY_CODES_TO_ROUND
    except (TypeError, ValueError):
        return False


@dataclass(frozen=True)
class WalletFees:
    """Fee configuration for the logged-in wallet, in minor units/ratios."""

    fee_percent: float = DEFAULT_FEE_PERCENT
    publisher_fee: float = DEFAULT_PUBLISHER_FEE
    minimum_fee: int = DEFAULT_MINIMUM_FEE
    fee_base: int = DEFAULT_FEE_BASE
    use_round: bool = False

    @classmethod
    def defaults(cls, currency: Any = None) -> "WalletFees":
        return cls(use_round=currency_uses_round(currency) if currency is not None else False)

    def _apply_rounding(self, value: float) -> int:
        import math
        # JS Math.round() rounds half UP, but Python's round() is banker's
        # rounding (round(6.5) == 6). Steam's script uses Math.round, so use
        # floor(x + 0.5) to match it exactly for the round-currencies.
        if self.use_round:
            return int(math.floor(value + 0.5))
        return int(math.floor(value))

    def fees_for_received(self, received: int) -> int:
        """Total fee charged on top of ``received`` (seller net) minor units.

        Per Steam's Dec-2025 rules: apply round/floor to the percentage+base
        first, then clamp to the minimum ($0.01 equivalent) — for both the
        Steam fee and the publisher fee.
        """
        if received <= 0:
            return 0
        steam_fee = max(
            self._apply_rounding(received * self.fee_percent + self.fee_base),
            self.minimum_fee,
        )
        publisher_fee = max(
            self._apply_rounding(received * self.publisher_fee), self.minimum_fee
        ) if self.publisher_fee > 0 else 0
        return int(steam_fee + publisher_fee)

    def listing_price_for_received(self, received: int) -> int:
        """Buyer price (what ``sellitem.price`` expects) for a desired net."""
        if received <= 0:
            return 0
        return int(received) + self.fees_for_received(int(received))

    def received_for_listing_price(self, listing_price: int) -> int:
        """Seller net for a given buyer/listing price.

        Steam derives fees from the net, then adds them, so this is the inverse
        of :meth:`listing_price_for_received`.  Because of the floor+minimum
        rounding not every listing price is reachable; we search for the
        highest net whose listing price does not exceed ``listing_price``,
        matching Steam's own iterative approach.
        """
        if listing_price <= 0:
            return 0
        # Upper bound: listing price / (1 + total fee rate) rounded up, then a
        # small guard so the loop always terminates near the true value.
        rate = 1.0 + self.fee_percent + max(self.publisher_fee, 0.0)
        net = int(listing_price / rate) + 2
        net = max(net, 0)
        while net > 0 and self.listing_price_for_received(net) > listing_price:
            net -= 1
        while self.listing_price_for_received(net + 1) <= listing_price:
            net += 1
        return net

    def minimum_listing_price(self) -> int:
        """Lowest buyer price Steam accepts (net 1 minor unit + fees).

        After the Dec-2025 change the publisher fee minimum is also $0.01
        equivalent for round-currencies, so the floor is 1 + max(fee, min)
        for both fees rather than the old flat "1+1+1 = 3".
        """
        return self.listing_price_for_received(1)


def parse_wallet_fees(text: str, currency: Any = None) -> Optional[WalletFees]:
    """Read the wallet fee config from a Steam market page's HTML/JSON.

    Steam embeds ``g_rgWalletInfo`` in the market page; depending on the
    endpoint it is either a plain JS object or a JSON-escaped blob.  We accept
    both and fall back to defaults for any field we cannot read.
    """
    if not text:
        return None

    def grab(field: str) -> Optional[str]:
        # Matches  "wallet_fee_percent":"0.05"  and  \"wallet_fee_percent\":\"0.05\"
        pattern = r'\\?"' + re.escape(field) + r'\\?"\s*:\s*\\?"?(-?\d+(?:\.\d+)?)\\?"?'
        match = re.search(pattern, text)
        return match.group(1) if match else None

    fee_percent_raw = grab("wallet_fee_percent")
    publisher_raw = grab("wallet_publisher_fee_percent_default")
    minimum_raw = grab("wallet_fee_minimum")
    base_raw = grab("wallet_fee_base")

    # Only treat the parse as successful if we found the primary fee rate.
    if fee_percent_raw is None:
        return None

    def as_float(value: Optional[str], default: float) -> float:
        try:
            return float(value) if value is not None else default
        except (TypeError, ValueError):
            return default

    def as_int(value: Optional[str], default: int) -> int:
        try:
            return int(float(value)) if value is not None else default
        except (TypeError, ValueError):
            return default

    return WalletFees(
        fee_percent=as_float(fee_percent_raw, DEFAULT_FEE_PERCENT),
        publisher_fee=as_float(publisher_raw, DEFAULT_PUBLISHER_FEE),
        minimum_fee=as_int(minimum_raw, DEFAULT_MINIMUM_FEE),
        fee_base=as_int(base_raw, DEFAULT_FEE_BASE),
        use_round=currency_uses_round(currency) if currency is not None else False,
    )


def estimate_income_cents(
    listing_price: int, fees: Optional[WalletFees] = None, currency: Any = None
) -> int:
    """Convenience helper: seller net for a listing (buyer) price."""
    wallet = fees or WalletFees.defaults(currency)
    return wallet.received_for_listing_price(listing_price)
