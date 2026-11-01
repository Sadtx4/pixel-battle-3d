const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 8090;
const ROOT = __dirname;
const players = new Map();
const gelWalls = new Map();
const GEL_LIFETIME = 30000;

function wallInShot(origin, direction, range, wall) {
  // A parede 3D tem largura 4.2 no eixo X local e espessura 0.42 no eixo Z local.
  // Rotação Y do Three.js: eixo normal da parede no mundo.
  const c = Math.cos(wall.yaw);
  const sn = Math.sin(wall.yaw);

  // Transformar origem e direção para o espaço local da parede.
  const ox = origin.x - wall.x;
  const oz = origin.z - wall.z;
  const localOx = ox * c - oz * sn;
  const localOz = ox * sn + oz * c;
  const localDx = direction.x * c - direction.z * sn;
  const localDz = direction.x * sn + direction.z * c;

  // Interseção com a caixa da parede, percorrendo o raio.
  let tMin = 0;
  let tMax = range;

  for (const [o, d, half] of [
    [localOx, localDx, 2.1],
    [origin.y, direction.y, 1.425],
    [localOz, localDz, 0.21]
  ]) {
    if (Math.abs(d) < 1e-8) {
      const center = half === 1.425 ? 1.425 : 0;
      const value = half === 1.425 ? o - center : o;
      if (value < -half || value > half) return false;
      continue;
    }

    const center = half === 1.425 ? 1.425 : 0;
    const a = (center - half - o) / d;
    const b = (center + half - o) / d;
    tMin = Math.max(tMin, Math.min(a, b));
    tMax = Math.min(tMax, Math.max(a, b));
    if (tMin > tMax) return false;
  }

  return tMin <= range && tMax >= 0 ? Math.max(0, tMin) : false;
}
function removeGelWall(id) {
  const wall = gelWalls.get(id);
  if (!wall) return;
  gelWalls.delete(id);
  broadcast({ type: 'gel_remove', id }, null, 'duel');
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const file = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));

  if (file.includes('..') || path.isAbsolute(file)) {
    res.writeHead(400).end('Caminho inválido');
    return;
  }

  const fullPath = path.join(ROOT, file);
  fs.readFile(fullPath, (err, data) => {
    if (err) {
      res.writeHead(404).end('Arquivo não encontrado');
      return;
    }

    const types = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8'
    };

    res.writeHead(200, {
      'Content-Type': types[path.extname(fullPath)] || 'application/octet-stream'
    });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function broadcast(data, except = null, room = null) {
  for (const client of wss.clients) {
    if (client === except || client.readyState !== WebSocket.OPEN) continue;
    const state = players.get(client.playerId);
    if (room && (!state || state.room !== room)) continue;
    send(client, data);
  }
}

function broadcastAdminOnlineCount() {
  const count = players.size;
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.isAdmin === true) {
      send(client, { type: 'online_count', count });
    }
  }
}

function coord(value) {
  return Number.isFinite(value)
    ? Math.max(-1000, Math.min(1000, value))
    : 0;
}

wss.on('connection', (ws) => {
  const id = crypto.randomUUID();
  ws.playerId = id;
  console.log('[CONEXAO] Jogador conectado:', id);

  const playerName = 'Jogador-' + id.slice(0, 4).toUpperCase();
  players.set(id, { name: playerName, x: 0, y: 0, z: 0, yaw: 0, weapon: 0, room: 'normal', hp: 200, lastShot: 0, gel: 3 });
  broadcastAdminOnlineCount();
  send(ws, { type: 'welcome', id, name: playerName });

  send(ws, {
    type: 'snapshot',
    players: Array.from(players.entries())
      .filter(([otherId, state]) => otherId !== id && state.room === 'normal')
      .map(([otherId, state]) => ({ id: otherId, ...state }))
  });

  broadcast({ type: 'join', id, name: playerName }, ws, 'normal');

  ws.on('message', (buffer) => {
    if (buffer.length > 4096) return;

    let msg;
    try {
      msg = JSON.parse(buffer.toString());
    } catch {
      return;
    }

    if (msg.type === 'admin_auth_start') {
      if (ws.isAdmin) {
        send(ws, { type: 'admin_auth_result', ok: true });
        return;
      }

      const encodedKey = process.env.ADMIN_PUBLIC_KEY;
      if (!encodedKey) {
        send(ws, { type: 'admin_auth_result', ok: false, reason: 'unavailable' });
        return;
      }

      try {
        crypto.createPublicKey({
          key: Buffer.from(encodedKey, 'base64'),
          format: 'der',
          type: 'spki'
        });
      } catch {
        send(ws, { type: 'admin_auth_result', ok: false, reason: 'unavailable' });
        return;
      }

      const challenge = crypto.randomBytes(32).toString('base64url');
      ws.adminChallenge = {
        value: challenge,
        expiresAt: Date.now() + 60000
      };

      send(ws, { type: 'admin_challenge', challenge });
      return;
    }

    if (msg.type === 'admin_auth_signature') {
      const pending = ws.adminChallenge;
      ws.adminChallenge = null;

      ws.adminAttempts = (ws.adminAttempts || 0) + 1;
      if (ws.adminAttempts > 5) {
        send(ws, { type: 'admin_auth_result', ok: false, reason: 'locked' });
        return;
      }

      if (!pending || Date.now() > pending.expiresAt ||
          typeof msg.signature !== 'string' || msg.signature.length > 1024) {
        send(ws, { type: 'admin_auth_result', ok: false, reason: 'invalid' });
        return;
      }

      try {
        const publicKey = crypto.createPublicKey({
          key: Buffer.from(process.env.ADMIN_PUBLIC_KEY || '', 'base64'),
          format: 'der',
          type: 'spki'
        });

        const signature = Buffer.from(msg.signature, 'base64');
        const valid = crypto.verify(
          'sha256',
          Buffer.from(pending.value, 'utf8'),
          publicKey,
          signature
        );

        if (valid) {
          ws.isAdmin = true;
          send(ws, { type: 'admin_auth_result', ok: true });
          broadcastAdminOnlineCount();
          console.log('[ADMIN] Acesso por chave do aparelho autorizado.');
        } else {
          send(ws, { type: 'admin_auth_result', ok: false, reason: 'invalid' });
        }
      } catch {
        send(ws, { type: 'admin_auth_result', ok: false, reason: 'unavailable' });
      }
      return;
    }

    if (msg.type === 'mode') {
      const state = players.get(id);
      if (!state) return;
      const room = msg.mode === 'duel' ? 'duel' : 'normal';
      console.log('[MODO]', id, 'solicitou', room, '| sala atual:', state.room);
      if (state.room === room) return;

      const oldRoom = state.room;
      if (room === 'duel') {
        const occupants = [...players.values()].filter(p => p.room === 'duel').length;
        if (occupants >= 2) {
          send(ws, { type: 'room_full', room: 'duel' });
          return;
        }
        state.hp = 200;
        state.lastShot = 0;
        state.gel = 3;
      }
      state.room = room;
      players.set(id, state);

      broadcast({ type: 'leave', id }, ws, oldRoom);
      send(ws, {
        type: 'snapshot',
        players: Array.from(players.entries())
          .filter(([otherId, other]) => otherId !== id && other.room === room)
          .map(([otherId, other]) => ({ id: otherId, ...other }))
      });
      broadcast({ type: 'join', id, name: state.name }, ws, room);
      if (room === 'duel') {
        send(ws, {
          type: 'gel_snapshot',
          walls: [...gelWalls.values()].map(w => ({
            id:w.id,x:w.x,z:w.z,yaw:w.yaw,ownerId:w.ownerId,inverted:w.inverted,expiresAt:w.expiresAt
          }))
        });
        send(ws, {type:'gel_count',playerId:id,charges:state.gel});
      }
    }

    if (msg.type === 'gel_place') {
      const state=players.get(id);
      console.log('[GEL RECEBIDO]', 'jogador:', id, 'sala:', state?.room, 'vida:', state?.hp, 'admin:', ws.isAdmin === true);
      if (!state || state.room!=='duel' || state.hp<=0) return;
      const x=coord(msg.x), z=coord(msg.z), yaw=coord(msg.yaw);
      if (Math.abs(x)>96 || Math.abs(z)>96) return;

      const ownedWalls = [...gelWalls.values()]
        .filter(w => w.ownerId === id)
        .sort((a, b) => a.createdAt - b.createdAt);

      while (ownedWalls.length >= 4) {
        const oldest = ownedWalls.shift();
        removeGelWall(oldest.id);
      }

      const wallId=String(msg.id || (id+':'+Date.now())).slice(0,100);
      const wall={id:wallId,x,z,yaw,ownerId:id,inverted:ws.isAdmin===true,createdAt:Date.now(),expiresAt:Date.now()+GEL_LIFETIME};
      console.log('[GEL]', 'jogador:', id, 'admin:', ws.isAdmin === true, 'inverted:', wall.inverted);
      gelWalls.set(wallId,wall);
      broadcast({type:'gel_place',wall:{
        id:wall.id,x:wall.x,z:wall.z,yaw:wall.yaw,ownerId:wall.ownerId,inverted:wall.inverted,expiresAt:wall.expiresAt
      }},null,'duel');
      setTimeout(()=>removeGelWall(wallId),GEL_LIFETIME);
    }

    if (msg.type === 'state') {
      const old = players.get(id);
      if (!old) return;

      const state = {
        name: old.name,
        x: coord(msg.x),
        y: coord(msg.y),
        z: coord(msg.z),
        yaw: coord(msg.yaw),
        weapon: Math.max(0, Math.min(5, Math.floor(coord(msg.weapon))))
      };

      const room = old.room || 'normal';
      players.set(id, { ...old, ...state, room });
      broadcast({ type: 'state', id, ...state }, ws, room);
    }

    if (msg.type === 'shoot') {
      console.log('[TIRO RECEBIDO]', id);
      const shooter = players.get(id);
      if (!shooter || shooter.room !== 'duel' || shooter.hp <= 0) {
        console.log('[PVP] Tiro ignorado:', {
          existe: !!shooter,
          sala: shooter?.room,
          hp: shooter?.hp
        });
        return;
      }

      console.log('[PVP] Tiro recebido:', id, {
        room: shooter.room,
        posicao: [shooter.x, shooter.y, shooter.z],
        origem: [msg.ox, msg.oy, msg.oz],
        direcao: [msg.dx, msg.dy, msg.dz]
      });

      const weapon = Math.max(0, Math.min(5, Math.floor(coord(msg.weapon))));
      const now = Date.now();
      const rates = [85, 175, 650, 1100, 380, 135];
      if (now - shooter.lastShot < rates[weapon]) return;
      shooter.lastShot = now;

      let dx = coord(msg.dx), dy = coord(msg.dy), dz = coord(msg.dz);
      const len = Math.hypot(dx, dy, dz);
      if (len < 0.5) return;
      dx /= len; dy /= len; dz /= len;

      const damageByWeapon = [13, 27, 96, 100, 48, 24];
      const origin = {
        x: coord(msg.ox),
        y: coord(msg.oy),
        z: coord(msg.oz)
      };
      const range = weapon === 3 ? 150 : 80;
      const direction={x:dx,y:dy,z:dz};

      for (const wall of gelWalls.values()) {
        const wallDistance = wallInShot(origin, direction, range, wall);
        if (wallDistance === false) continue;

        let nearestTarget = Infinity;
        for (const [targetId, target] of players.entries()) {
          if (targetId === id || target.room !== 'duel' || target.hp <= 0) continue;

          const tx = target.x - origin.x;
          const ty = target.y + 1.2 - origin.y;
          const tz = target.z - origin.z;
          const along = tx * dx + ty * dy + tz * dz;
          const miss = Math.hypot(
            tx - along * dx,
            ty - along * dy,
            tz - along * dz
          );

          if (along > 0 && along <= range && miss <= 2.0) {
            nearestTarget = Math.min(nearestTarget, along);
          }
        }

        if (wallDistance < nearestTarget) return;
      }

      for (const [targetId, target] of players.entries()) {
        if (targetId === id || target.room !== 'duel' || target.hp <= 0) continue;

        const tx = target.x - origin.x;
        const ty = target.y + 1.2 - origin.y;
        const tz = target.z - origin.z;
        const along = tx * dx + ty * dy + tz * dz;
        const miss = Math.hypot(
          tx - along * dx,
          ty - along * dy,
          tz - along * dz
        );

        console.log('[PVP] Alvo:', targetId, {
          sala: target.room,
          hp: target.hp,
          distancia: along.toFixed(2),
          erro: miss.toFixed(2),
          alcance: range
        });

        if (along < 0 || along > range || miss > 2.0) continue;

        target.hp = Math.max(0, target.hp - damageByWeapon[weapon]);
        console.log('[PVP] ACERTO!', targetId, 'vida restante:', target.hp);
        send(ws, {
          type: 'pvp_damage', targetId, attackerId: id,
          hp: target.hp, damage: damageByWeapon[weapon]
        });
        const targetWs = [...wss.clients].find(c => c.playerId === targetId);
        if (targetWs) send(targetWs, {
          type: 'pvp_damage', targetId, attackerId: id,
          hp: target.hp, damage: damageByWeapon[weapon]
        });

        if (target.hp <= 0) {
          broadcast({
            type: 'pvp_end', winnerId: id, loserId: targetId
          }, null, 'duel');
        }
        break;
      }
    }
  });

  ws.on('close', () => {
    for (const [wallId, wall] of gelWalls.entries()) {
      if (wall.ownerId === id) removeGelWall(wallId);
    }
    const room = players.get(id)?.room || 'normal';
    players.delete(id);
    broadcastAdminOnlineCount();
    broadcast({ type: 'leave', id }, null, room);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Pixel Battle server ativo na porta ${PORT}`);
  console.log(`Teste local: http://127.0.0.1:${PORT}`);
});
