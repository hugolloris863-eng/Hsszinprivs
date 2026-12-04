'use strict';
/**
 * Sistema de amigos (mensagens fr_*).
 * - O cliente tem um `uid` secreto; para os outros jogadores só aparece um `id` público (hash).
 * - Convite DUO aceito => os dois ficam na mesma dupla ao apertar BATTLE.
 */
module.exports = function (ctx) {
  const { db, send, int } = ctx;
  const MAXF = 100, MAXR = 50;

  const P = pid => db.byPid[pid];
  const pub = p => ({ id: p.pid, n: p.n, skin: p.skin, lv: p.lv });
  const pubOn = p => Object.assign(pub(p), { on: ctx.isOnline(p.pid) ? 1 : 0 });
  const me = c => (c.uid ? db.players[c.uid] : null);
  const has = (a, x) => a.indexOf(x) >= 0;
  const rm = (a, x) => { const i = a.indexOf(x); if (i >= 0) a.splice(i, 1); };

  const state = p => ({
    t: 'fr_state',
    friends: p.fr.map(P).filter(Boolean).map(pubOn),
    inc: p.inc.map(P).filter(Boolean).map(pub),
    out: p.out.map(P).filter(Boolean).map(pub)
  });
  function push(pid) {
    const p = P(pid); if (!p) return;
    const s = state(p);
    for (const c of ctx.online(pid)) send(c, s);
  }
  function note(pid, o) { o.t = 'fr_note'; for (const c of ctx.online(pid)) send(c, o); }
  function befriend(a, b) {
    rm(a.inc, b.pid); rm(a.out, b.pid); rm(b.inc, a.pid); rm(b.out, a.pid);
    if (!has(a.fr, b.pid)) a.fr.push(b.pid);
    if (!has(b.fr, a.pid)) b.fr.push(a.pid);
  }

  return {
    push,
    handle(c, m) {
      if (m.t === 'fr_hi') {
        const p = ctx.upsert(m.uid, m);
        if (p) ctx.identify(c, p);
        return;
      }
      const a = me(c); if (!a) return;
      const b = m.to != null ? P(m.to) : m.from != null ? P(m.from) : m.id != null ? P(m.id) : null;

      switch (m.t) {
        case 'fr_get':
          send(c, state(a));
          break;

        case 'fr_search': {
          const q = String(m.q || '').trim().toLowerCase().slice(0, 12);
          if (q.length < 2) break;
          const now = Date.now();
          if (c.frs && now - c.frs < 400) break; c.frs = now;
          const list = [];
          for (const uid in db.players) {
            const p = db.players[uid];
            if (p === a || p.n.toLowerCase().indexOf(q) < 0) continue;
            const rel = has(a.fr, p.pid) ? 'friend' : has(a.out, p.pid) ? 'out' : has(a.inc, p.pid) ? 'in' : 'none';
            list.push(Object.assign(pubOn(p), { rel }));
            if (list.length >= 60) break;
          }
          list.sort((x, y) => y.on - x.on || String(x.n).localeCompare(String(y.n)));
          send(c, { t: 'fr_res', q: m.q, list: list.slice(0, 20) });
          break;
        }

        case 'fr_add': {
          if (!b || b === a || has(a.fr, b.pid) || has(a.out, b.pid)) break;
          if (has(a.inc, b.pid)) { // ele já tinha me adicionado: vira amizade
            befriend(a, b); note(b.pid, { k: 'acc', from: pub(a) });
          } else {
            if (a.out.length >= MAXR || b.inc.length >= MAXR || a.fr.length >= MAXF) break;
            a.out.push(b.pid); b.inc.push(a.pid);
            note(b.pid, { k: 'req', from: pub(a) });
          }
          push(a.pid); push(b.pid); ctx.save();
          break;
        }

        case 'fr_acc':
          if (!b || !has(a.inc, b.pid) || a.fr.length >= MAXF) break;
          befriend(a, b);
          note(b.pid, { k: 'acc', from: pub(a) });
          push(a.pid); push(b.pid); ctx.save();
          break;

        case 'fr_dec':
          if (!b) break;
          rm(a.inc, b.pid); rm(b.out, a.pid);
          push(a.pid); push(b.pid); ctx.save();
          break;

        case 'fr_rem':
          if (!b) break;
          rm(a.fr, b.pid); rm(b.fr, a.pid);
          push(a.pid); push(b.pid); ctx.save();
          break;

        case 'fr_prof':
          if (!b) break;
          send(c, { t: 'fr_prof', p: { id: b.pid, n: b.n, skin: b.skin, lv: b.lv, tro: b.tro, w: b.w, g: b.g, on: ctx.isOnline(b.pid) ? 1 : 0 } });
          break;

        case 'fr_inv':
          if (!b || !has(a.fr, b.pid)) break;
          if (!ctx.isOnline(b.pid)) { send(c, { t: 'fr_note', k: 'invfail', from: { n: b.n } }); break; }
          note(b.pid, { k: 'inv', from: pub(a), m: int(m.m, 0, 6) });
          break;

        case 'fr_invr':
          if (!b || !has(a.fr, b.pid)) break;
          note(b.pid, { k: m.ok ? 'invok' : 'invno', from: pub(a) });
          if (m.ok) ctx.link(a.pid, b.pid);
          break;
      }
    }
  };
};
