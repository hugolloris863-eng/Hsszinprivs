'use strict';
/**
 * Salas com código de 6 caracteres (mensagens grp_*).
 * Só o líder inicia a partida. Se o líder sai, o jogador mais antigo vira líder.
 */
const crypto = require('crypto');

module.exports = function (ctx) {
  const { send, clean, int } = ctx;
  const AL = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const rooms = new Map();

  const roomCap = r => (r.mo === 6 ? 16 : 12);
  const matchCap = mo => ({ 0: 24, 4: 2, 5: 20, 6: 16 }[mo] || 12);
  const err = (c, msg) => send(c, { t: 'grp_err', msg });

  function newCode() {
    for (;;) {
      const b = crypto.randomBytes(6); let s = '';
      for (let i = 0; i < 6; i++) s += AL[b[i] % AL.length];
      if (!rooms.has(s)) return s;
    }
  }
  function prof(c, m) {
    c.name = clean(m.n) || c.name || 'Jogador';
    c.skin = int(m.skin, 0, 60, c.skin | 0);
    c.pro = m.pro ? 1 : 0;
  }
  const stateFor = (r, c) => ({
    t: 'grp_state', code: r.code, leader: r.leader.id, me: c.id, mo: r.mo, dq: r.dq,
    members: r.members.map(p => ({ id: p.id, n: p.name, skin: p.skin, pro: p.pro }))
  });
  function bcast(r) { for (const p of r.members) send(p, stateFor(r, p)); }

  function leave(c) {
    const r = c.room; if (!r) return;
    c.room = null;
    const i = r.members.indexOf(c); if (i >= 0) r.members.splice(i, 1);
    if (!r.members.length) { rooms.delete(r.code); return; }
    if (r.leader === c) r.leader = r.members[0];
    bcast(r);
  }

  return {
    close: leave,
    handle(c, m) {
      const r = c.room;
      switch (m.t) {
        case 'grp_create': {
          leave(c); prof(c, m);
          const room = { code: newCode(), leader: c, members: [c], mo: 0, dq: 0, ban: new Map() };
          rooms.set(room.code, room); c.room = room;
          send(c, stateFor(room, c));
          break;
        }

        case 'grp_join': {
          const code = String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
          const room = rooms.get(code);
          if (!room) return err(c, 'Sala não encontrada');
          if (c.room === room) { send(c, stateFor(room, c)); return; }
          const exp = room.ban.get(c.uid || c.ip);
          if (exp && exp > Date.now()) return err(c, 'Você foi removido desta sala');
          if (room.members.length >= roomCap(room)) return err(c, 'Sala cheia');
          leave(c); prof(c, m);
          room.members.push(c); c.room = room;
          bcast(room);
          break;
        }

        case 'grp_leave':
          leave(c);
          break;

        case 'grp_kick': {
          if (!r || r.leader !== c) return;
          const t = r.members.find(p => p.id === m.id && p !== c);
          if (!t) return;
          r.members.splice(r.members.indexOf(t), 1); t.room = null;
          r.ban.set(t.uid || t.ip, Date.now() + 5 * 60e3);
          send(t, { t: 'grp_left', msg: 'Você foi removido da sala' });
          bcast(r);
          break;
        }

        case 'grp_upd': {
          if (!r) return;
          const before = [c.name, c.skin, c.pro, r.mo, r.dq].join('|');
          prof(c, m);
          if (r.leader === c) {
            r.mo = int(m.mo, 0, 6);
            r.dq = (m.dq && r.mo !== 4 && r.mo !== 6) ? 1 : 0;
          }
          if (before !== [c.name, c.skin, c.pro, r.mo, r.dq].join('|')) bcast(r);
          break;
        }

        case 'grp_start': {
          if (!r || r.leader !== c) return;
          const mo = int(m.mdn, 0, 6);
          const du = mo === 4 ? 1 : 0;
          const dq = (m.dq && mo !== 4 && mo !== 6) ? 1 : 0;
          const cm = m.c ? 1 : 0;
          const pl = [r.leader].concat(r.members.filter(p => p !== r.leader));
          if (du && pl.length !== 2) return err(c, 'O modo 1x1 precisa de exatamente 2 jogadores');
          if (pl.length > matchCap(mo)) return err(c, 'Jogadores demais para este modo');
          r.mo = mo; r.dq = dq;
          const info = ctx.createMatch(pl, { mo, du, dq, c: cm });
          const msg = { t: 'grp_start', seed: info.seed, c: cm, mdn: mo, dq, ps: info.ps };
          for (const p of pl) send(p, msg);
          bcast(r);
          break;
        }
      }
    }
  };
};
