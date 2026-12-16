"""Intercept the REAL sellitem request the inventory page sends.

Opens the sell dialog for a real (cheap) item via the page's own UI code,
monkey-patches fetch/XHR to capture the exact payload, then aborts before
any real listing. Nothing is actually listed.
"""
import sys, json, time
sys.path.insert(0, r"E:/workbudy/2026-12-16-16-49-23/steam-inventory-manager")
from steam_inv.config import Config
from steam_inv.steam_client import SteamClient

c = SteamClient(Config())
c.resolve_identity()
b = c._get_bridge()
b.ensure()
inv = "https://steamcommunity.com/profiles/%s/inventory" % c.config.steamid
b._command("Page.navigate", {"url": inv})
time.sleep(5)

# Install capture hooks into the page.
b._eval(r"""
window.__cap = [];
(function(){
  const of = window.fetch;
  window.fetch = function(u, o){
    try { if (String(u).indexOf('sellitem')>=0) window.__cap.push({url:String(u), opt:o}); } catch(e){}
    return of.apply(this, arguments);
  };
  const op = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function(m,u){ this.__u=u; return op.apply(this,arguments); };
  XMLHttpRequest.prototype.send = function(body){
    try { if (String(this.__u).indexOf('sellitem')>=0) window.__cap.push({url:String(this.__u), body:body}); } catch(e){}
    return os.apply(this, arguments);
  };
})();
"capture installed""")

# Inspect the DOM for the sell controls of the first marketable item.
info = b._eval(r"""
(function(){
  var out = {};
  out.itemNodes = document.querySelectorAll('[id^="item_"]').length;
  var sell = document.querySelectorAll('.item_sell, [id^="sell"], a.sell, .btn_sell');
  out.sellCandidates = sell.length;
  out.sample = [];
  for (var i=0;i<Math.min(sell.length,6);i++){
    out.sample.push({id:sell[i].id, cls:sell[i].className, txt:(sell[i].textContent||'').trim().slice(0,40)});
  }
  out.hasSellItemDialog = !!document.getElementById('sellItemDialog');
  out.gsession = (typeof g_sessionID!=='undefined')?g_sessionID:'';
  return JSON.stringify(out);
})()
""")
print("DOM:", info)

c.close()
print("DONE")
