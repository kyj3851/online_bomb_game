const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(__dirname));

const PORT = process.env.PORT || 3000;
const rooms = new Map();

const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function code() {
  let c;
  do {
    c = Array.from(
      { length: 5 },
      () => alphabet[Math.floor(Math.random() * alphabet.length)]
    ).join('');
  } while (rooms.has(c));
  return c;
}

function clean(room) {
  return {
    code: room.code,
    host: room.host,
    started: room.started,
    players: room.players.map(p => ({
      id: p.id,
      name: p.name,
      alive: p.alive,
      hasBomb: p.id === room.holder
    })),
    holder: room.holder,
    endsAt: room.endsAt
  };
}

function emitRoom(room) {
  io.to(room.code).emit('state', clean(room));
}

function stopTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
}

function endRound(room) {
  stopTimer(room);
  room.started = false;
  room.holder = null;
  room.endsAt = null;

  room.players.forEach(p => p.alive = true);

  emitRoom(room);
  io.to(room.code).emit(
    'notice',
    '라운드가 끝났습니다! 방장이 다시 시작할 수 있어요.'
  );
}

function scheduleExplosion(room) {
  stopTimer(room);

  const delay = 10000 + Math.floor(Math.random() * 10001);
  room.endsAt = Date.now() + delay;

  room.timer = setTimeout(() => {
    if (!room.started) return;

    const p = room.players.find(
      x => x.id === room.holder && x.alive
    );

    if (!p) return;

    p.alive = false;

    io.to(room.code).emit(
      'notice',
      `💥 ${p.name}님에게 폭탄이 터졌습니다!`
    );

    const alive = room.players.filter(x => x.alive);

    if (alive.length <= 1) {
      if (alive[0]) {
        io.to(room.code).emit(
          'notice',
          `🏆 ${alive[0].name}님이 마지막 생존자입니다!`
        );
      }

      endRound(room);
    } else {
      room.holder = alive[
        Math.floor(Math.random() * alive.length)
      ].id;

      scheduleExplosion(room);
      emitRoom(room);
    }
  }, delay);
}

io.on('connection', socket => {

  // 방 만들기
  socket.on('createRoom', ({ name }) => {
    name = String(name || '플레이어').trim().slice(0, 14)
      || '플레이어';

    const c = code();

    const room = {
      code: c,
      host: socket.id,
      players: [
        { id: socket.id, name, alive: true }
      ],
      started: false,
      holder: null,
      endsAt: null,
      timer: null
    };

    rooms.set(c, room);
    socket.join(c);
    socket.data.room = c;

    socket.emit('joined', { code: c, host: true });
    emitRoom(room);
  });

  // 방 입장
  socket.on('joinRoom', ({ code: c, name }) => {
    c = String(c || '').trim().toUpperCase();

    const room = rooms.get(c);

    name = String(name || '플레이어').trim().slice(0, 14)
      || '플레이어';

    if (!room) {
      return socket.emit('errorMsg', '방 코드가 맞지 않습니다.');
    }

    if (room.started) {
      return socket.emit('errorMsg', '게임이 이미 시작됐습니다.');
    }

    if (room.players.length >= 20) {
      return socket.emit('errorMsg', '방이 꽉 찼습니다. (최대 20명)');
    }

    room.players.push({
      id: socket.id,
      name,
      alive: true
    });

    socket.join(c);
    socket.data.room = c;

    socket.emit('joined', {
      code: c,
      host: room.host === socket.id
    });

    emitRoom(room);
    io.to(c).emit('notice', `${name}님이 입장했습니다.`);
  });

  // 게임 시작
  socket.on('startGame', () => {
    const c = socket.data.room;
    const room = rooms.get(c);

    if (!room) {
      return socket.emit('errorMsg', '방 정보를 찾을 수 없습니다.');
    }

    // 실제 방장 확인
    const player = room.players.find(p => p.id === socket.id);

    if (!player || room.host !== player.id) {
      return socket.emit('errorMsg', '방장만 게임을 시작할 수 있습니다.');
    }

    if (room.players.length < 2) {
      return socket.emit('errorMsg', '2명 이상 모여야 시작할 수 있습니다.');
    }

    if (room.started) return;

    room.started = true;
    room.players.forEach(p => p.alive = true);

    room.holder = room.players[
      Math.floor(Math.random() * room.players.length)
    ].id;

    scheduleExplosion(room);
    emitRoom(room);

    io.to(room.code).emit(
      'notice',
      '게임 시작! 폭탄을 가진 플레이어는 전달 버튼을 누르세요!'
    );
  });

  // 폭탄 전달
  socket.on('passBomb', () => {
    const room = rooms.get(socket.data.room);

    if (!room || !room.started || room.holder !== socket.id) {
      return socket.emit(
        'errorMsg',
        '지금 폭탄을 가지고 있지 않습니다.'
      );
    }

    const targets = room.players.filter(
      p => p.alive && p.id !== socket.id
    );

    if (!targets.length) return;

    const target = targets[
      Math.floor(Math.random() * targets.length)
    ];

    room.holder = target.id;

    scheduleExplosion(room);
    emitRoom(room);

    io.to(room.code).emit(
      'notice',
      `➡️ 폭탄 전달! ${target.name}님에게 갔습니다.`
    );
  });

  // 게임 초기화
  socket.on('resetGame', () => {
    const room = rooms.get(socket.data.room);

    if (!room || room.host !== socket.id) {
      return socket.emit('errorMsg', '방장만 초기화할 수 있습니다.');
    }

    endRound(room);
  });

  // 접속 종료
  socket.on('disconnect', () => {
    const c = socket.data.room;
    const room = rooms.get(c);

    if (!room) return;

    const wasHolder = room.holder === socket.id;

    room.players = room.players.filter(
      p => p.id !== socket.id
    );

    if (!room.players.length) {
      stopTimer(room);
      rooms.delete(c);
      return;
    }

    if (room.host === socket.id) {
      room.host = room.players[0].id;
    }

    if (room.started && wasHolder) {
      const alive = room.players.filter(p => p.alive);

      room.holder = alive.length
        ? alive[Math.floor(Math.random() * alive.length)].id
        : null;

      if (room.holder) scheduleExplosion(room);
    }

    if (
      room.started &&
      room.players.filter(p => p.alive).length <= 1
    ) {
      endRound(room);
    } else {
      emitRoom(room);
    }

    io.to(c).emit('notice', '플레이어가 나갔습니다.');
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
});
