const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.set('trust proxy', 1);
app.use(express.json());
app.use(express.static(__dirname));

const PORT = process.env.PORT || 3000;

if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL 환경변수가 없습니다.');
    process.exit(1);
}

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

const sessionMiddleware = session({
    store: new PgSession({
        pool,
        createTableIfMissing: true
    }),
    secret: process.env.SESSION_SECRET || 'change-this-secret-before-launch',
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        secure: 'auto',
        sameSite: 'lax',
        maxAge: 30 * 24 * 60 * 60 * 1000
    }
});

app.use(sessionMiddleware);
io.engine.use(sessionMiddleware);

const rooms = new Map();

// 관리자 비밀번호
function checkAdminPassword(password) {
    const saved = process.env.ADMIN_PASSWORD;
    if (!saved || !password) return false;

    const a = Buffer.from(String(password));
    const b = Buffer.from(String(saved));

    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

function requireAdmin(req, res, next) {
    if (!req.session.admin) {
        return res.status(401).json({
            message: '관리자 로그인이 필요합니다.'
        });
    }
    next();
}

function requireAdminPassword(req, res, next) {
    if (!checkAdminPassword(req.body.adminPassword)) {
        return res.status(403).json({
            message: '관리자 비밀번호가 틀렸습니다.'
        });
    }
    next();
}

// 데이터베이스 준비
async function initDB() {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
            id BIGSERIAL PRIMARY KEY,
            username VARCHAR(16) UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    await pool.query(`
        CREATE TABLE IF NOT EXISTS game_records (
            id BIGSERIAL PRIMARY KEY,
            user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
            username VARCHAR(16) NOT NULL,
            room_code VARCHAR(5),
            result VARCHAR(10) NOT NULL,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    await pool.query(`
        ALTER TABLE game_records
        ADD COLUMN IF NOT EXISTS opponent_names TEXT DEFAULT ''
    `);

    await pool.query(`
        CREATE INDEX IF NOT EXISTS game_records_user_id_idx
        ON game_records(user_id)
    `);

    console.log('Database ready');
}

// 회원가입
app.post('/api/register', async (req, res) => {
    try {
        const username = String(req.body.username || '').trim();
        const password = String(req.body.password || '');

        if (!/^[a-zA-Z0-9_-]{3,16}$/.test(username)) {
            return res.status(400).json({
                message: '아이디는 영문, 숫자, _, -를 사용해 3~16자로 만들어 주세요.'
            });
        }

        if (password.length < 6 || password.length > 72) {
            return res.status(400).json({
                message: '비밀번호는 6~72자로 만들어 주세요.'
            });
        }

        const hash = await bcrypt.hash(password, 12);

        const result = await pool.query(
            `INSERT INTO users (username, password_hash)
             VALUES ($1, $2)
             RETURNING id, username`,
            [username, hash]
        );

        req.session.userId = result.rows[0].id;
        req.session.username = result.rows[0].username;

        req.session.save(err => {
            if (err) {
                return res.status(500).json({
                    message: '로그인 저장 실패'
                });
            }

            res.json({
                message: '회원가입 성공!',
                user: result.rows[0]
            });
        });

    } catch (err) {
        if (err.code === '23505') {
            return res.status(409).json({
                message: '이미 사용 중인 아이디입니다.'
            });
        }

        console.error(err);
        res.status(500).json({
            message: '회원가입 중 오류가 발생했습니다.'
        });
    }
});

// 로그인
app.post('/api/login', async (req, res) => {
    try {
        const username = String(req.body.username || '').trim();
        const password = String(req.body.password || '');

        const result = await pool.query(
            'SELECT * FROM users WHERE username = $1',
            [username]
        );

        if (!result.rows.length) {
            return res.status(401).json({
                message: '아이디 또는 비밀번호가 틀렸습니다.'
            });
        }

        const user = result.rows[0];
        const valid = await bcrypt.compare(password, user.password_hash);

        if (!valid) {
            return res.status(401).json({
                message: '아이디 또는 비밀번호가 틀렸습니다.'
            });
        }

        req.session.regenerate(err => {
            if (err) {
                return res.status(500).json({
                    message: '로그인 실패'
                });
            }

            req.session.userId = user.id;
            req.session.username = user.username;

            req.session.save(err => {
                if (err) {
                    return res.status(500).json({
                        message: '로그인 저장 실패'
                    });
                }

                res.json({
                    message: '로그인 성공!',
                    user: {
                        id: user.id,
                        username: user.username
                    }
                });
            });
        });

    } catch (err) {
        console.error(err);
        res.status(500).json({
            message: '로그인 중 오류가 발생했습니다.'
        });
    }
});

// 로그인 상태
app.get('/api/me', (req, res) => {
    if (!req.session.userId) {
        return res.json({ loggedIn: false });
    }

    res.json({
        loggedIn: true,
        username: req.session.username
    });
});

// 로그아웃
app.post('/api/logout', (req, res) => {
    req.session.destroy(err => {
        if (err) {
            return res.status(500).json({
                message: '로그아웃 실패'
            });
        }

        res.clearCookie('connect.sid');
        res.json({ message: '로그아웃했습니다.' });
    });
});

// 내 전적
app.get('/api/stats', async (req, res) => {
    if (!req.session.userId) {
        return res.status(401).json({
            message: '로그인이 필요합니다.'
        });
    }

    try {
        const result = await pool.query(`
            SELECT
                COUNT(*) FILTER (WHERE result = 'win') AS wins,
                COUNT(*) FILTER (WHERE result = 'loss') AS losses
            FROM game_records
            WHERE user_id = $1
        `, [req.session.userId]);

        res.json(result.rows[0]);

    } catch (err) {
        console.error(err);
        res.status(500).json({
            message: '전적 조회 실패'
        });
    }
});

// 내 게임 기록
app.get('/api/reports', async (req, res) => {
    if (!req.session.userId) {
        return res.status(401).json({
            message: '로그인이 필요합니다.'
        });
    }

    try {
        const result = await pool.query(`
            SELECT username, opponent_names, room_code, result, created_at
            FROM game_records
            WHERE user_id = $1
            ORDER BY created_at DESC
            LIMIT 30
        `, [req.session.userId]);

        res.json(result.rows);

    } catch (err) {
        console.error(err);
        res.status(500).json({
            message: '기록 조회 실패'
        });
    }
});

// 관리자 로그인
app.post('/api/admin/login', (req, res) => {
    const password = String(req.body.password || '');

    if (!process.env.ADMIN_PASSWORD) {
        return res.status(500).json({
            message: 'ADMIN_PASSWORD 환경변수를 설정해 주세요.'
        });
    }

    if (!checkAdminPassword(password)) {
        return res.status(401).json({
            message: '관리자 비밀번호가 틀렸습니다.'
        });
    }

    req.session.regenerate(err => {
        if (err) {
            return res.status(500).json({
                message: '관리자 로그인 실패'
            });
        }

        req.session.admin = true;

        req.session.save(err => {
            if (err) {
                return res.status(500).json({
                    message: '관리자 로그인 저장 실패'
                });
            }

            res.json({ success: true });
        });
    });
});

// 관리자 로그인 확인
app.get('/api/admin/me', requireAdmin, (req, res) => {
    res.json({ loggedIn: true });
});

// 관리자 로그아웃
app.post('/api/admin/logout', requireAdmin, (req, res) => {
    req.session.destroy(err => {
        if (err) {
            return res.status(500).json({
                message: '로그아웃 실패'
            });
        }

        res.clearCookie('connect.sid');
        res.json({ message: '관리자 로그아웃 완료' });
    });
});

// 회원 목록
app.get('/api/admin/users', requireAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                u.id,
                u.username,
                u.created_at,
                COUNT(g.id)::int AS games
            FROM users u
            LEFT JOIN game_records g ON g.user_id = u.id
            GROUP BY u.id
            ORDER BY u.id DESC
        `);

        res.json(result.rows);

    } catch (err) {
        console.error(err);
        res.status(500).json({
            message: '회원 목록 조회 실패'
        });
    }
});

// 전체 게임 기록
app.get('/api/admin/reports', requireAdmin, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT id, user_id, username, opponent_names,
                   room_code, result, created_at
            FROM game_records
            ORDER BY created_at DESC
            LIMIT 500
        `);

        res.json(result.rows);

    } catch (err) {
        console.error(err);
        res.status(500).json({
            message: '게임 기록 조회 실패'
        });
    }
});

// 특정 회원 기록 삭제
app.delete(
    '/api/admin/users/:id/reports',
    requireAdmin,
    requireAdminPassword,
    async (req, res) => {
        try {
            const result = await pool.query(
                'DELETE FROM game_records WHERE user_id = $1',
                [req.params.id]
            );

            res.json({
                message: '해당 회원의 게임 기록을 삭제했습니다.',
                deleted: result.rowCount
            });

        } catch (err) {
            console.error(err);
            res.status(500).json({
                message: '게임 기록 삭제 실패'
            });
        }
    }
);

// 회원 한 명 삭제
app.delete(
    '/api/admin/users/:id',
    requireAdmin,
    requireAdminPassword,
    async (req, res) => {
        const client = await pool.connect();

        try {
            await client.query('BEGIN');

            const id = req.params.id;

            await client.query(
                'DELETE FROM game_records WHERE user_id = $1',
                [id]
            );

            const result = await client.query(
                'DELETE FROM users WHERE id = $1 RETURNING username',
                [id]
            );

            await client.query('COMMIT');

            if (!result.rowCount) {
                return res.status(404).json({
                    message: '회원을 찾을 수 없습니다.'
                });
            }

            res.json({
                message: `${result.rows[0].username} 회원을 삭제했습니다.`
            });

        } catch (err) {
            await client.query('ROLLBACK');
            console.error(err);

            res.status(500).json({
                message: '회원 삭제 실패'
            });

        } finally {
            client.release();
        }
    }
);

// 전체 게임 기록 삭제
app.delete(
    '/api/admin/reports',
    requireAdmin,
    requireAdminPassword,
    async (req, res) => {
        try {
            const result = await pool.query(
                'DELETE FROM game_records'
            );

            res.json({
                message: '전체 게임 기록을 삭제했습니다.',
                deleted: result.rowCount
            });

        } catch (err) {
            console.error(err);
            res.status(500).json({
                message: '전체 기록 삭제 실패'
            });
        }
    }
);

// 게임 기록 저장
async function saveResults(room) {
    if (room.roundRecorded) return;

    room.roundRecorded = true;

    const winner = room.players.find(p => p.alive);

    for (const player of room.players) {
        if (!player.userId) continue;

        const opponents = room.players
            .filter(p => p.id !== player.id)
            .map(p => p.name)
            .join(', ');

        try {
            await pool.query(`
                INSERT INTO game_records
                (user_id, username, room_code, result, opponent_names)
                VALUES ($1, $2, $3, $4, $5)
            `, [
                player.userId,
                player.name,
                room.code,
                winner && winner.id === player.id ? 'win' : 'loss',
                opponents
            ]);

        } catch (err) {
            console.error('기록 저장 실패:', err);
        }
    }
}

// 게임 방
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

// 타이머 중지 + 이전 타이머 무효화
function stopTimer(room) {
    room.timerVersion = (room.timerVersion || 0) + 1;

    if (room.timer) {
        clearTimeout(room.timer);
    }

    room.timer = null;
}

// 라운드 종료
function endRound(room, save = true) {
    stopTimer(room);

    if (save) {
        saveResults(room);
    }

    room.started = false;
    room.holder = null;
    room.endsAt = null;

    room.players.forEach(p => {
        p.alive = true;
    });

    emitRoom(room);

    io.to(room.code).emit(
        'notice',
        '라운드가 끝났습니다! 방장이 다시 시작할 수 있어요.'
    );
}

// 폭탄 타이머
function scheduleExplosion(room) {
    stopTimer(room);

    if (!room.started || !room.holder) return;

    const version = room.timerVersion;
    const holderAtStart = room.holder;

    const delay = 10000 + Math.floor(Math.random() * 10001);

    room.endsAt = Date.now() + delay;

    console.log(
        `[폭탄 타이머] 방 ${room.code}, 보유자 ${holderAtStart}, ${delay}ms`
    );

    room.timer = setTimeout(() => {
        // 이전 타이머라면 무시
        if (version !== room.timerVersion) return;

        // 게임이 끝났다면 무시
        if (!room.started) return;

        // 폭탄 보유자가 바뀌었다면 무시
        if (room.holder !== holderAtStart) return;

        const player = room.players.find(
            p => p.id === holderAtStart && p.alive
        );

        if (!player) {
            console.log('[폭탄 타이머] 보유자를 찾을 수 없습니다.');
            return;
        }

        // 폭탄 폭발
        player.alive = false;

        console.log(
            `[폭탄 폭발] 방 ${room.code}, 탈락자 ${player.name}`
        );

        io.to(room.code).emit(
            'notice',
            `💥 ${player.name}님에게 폭탄이 터졌습니다!`
        );

        const alive = room.players.filter(p => p.alive);

        if (alive.length <= 1) {
            if (alive.length === 1) {
                io.to(room.code).emit(
                    'notice',
                    `🏆 ${alive[0].name}님이 마지막 생존자입니다!`
                );
            }

            endRound(room);
            return;
        }

        // 다음 폭탄 보유자 지정
        const nextPlayer = alive[
            Math.floor(Math.random() * alive.length)
        ];

        room.holder = nextPlayer.id;

        emitRoom(room);

        io.to(room.code).emit(
            'notice',
            `💣 폭탄이 ${nextPlayer.name}님에게 이동했습니다!`
        );

        // 새 보유자의 타이머 시작
        scheduleExplosion(room);

    }, delay);
}

// 소켓 연결
io.on('connection', socket => {
    socket.data.userId = socket.request.session?.userId || null;
    socket.data.username = socket.request.session?.username || null;

    // 방 만들기
    socket.on('createRoom', ({ name } = {}) => {
        name = String(name || socket.data.username || '플레이어')
            .trim()
            .slice(0, 14) || '플레이어';

        const c = code();

        const room = {
            code: c,
            host: socket.id,
            players: [{
                id: socket.id,
                name,
                alive: true,
                userId: socket.data.userId || null
            }],
            started: false,
            holder: null,
            endsAt: null,
            timer: null,
            timerVersion: 0,
            roundRecorded: false
        };

        rooms.set(c, room);

        socket.join(c);
        socket.data.room = c;

        socket.emit('joined', {
            code: c,
            host: true
        });

        emitRoom(room);
    });

    // 방 입장
    socket.on('joinRoom', ({ code: c, name } = {}) => {
        c = String(c || '').trim().toUpperCase();

        const room = rooms.get(c);

        name = String(name || socket.data.username || '플레이어')
            .trim()
            .slice(0, 14) || '플레이어';

        if (!room) {
            return socket.emit(
                'errorMsg',
                '방 코드가 맞지 않습니다.'
            );
        }

        if (room.started) {
            return socket.emit(
                'errorMsg',
                '게임이 이미 시작됐습니다.'
            );
        }

        if (room.players.length >= 20) {
            return socket.emit(
                'errorMsg',
                '방이 꽉 찼습니다. (최대 20명)'
            );
        }

        room.players.push({
            id: socket.id,
            name,
            alive: true,
            userId: socket.data.userId || null
        });

        socket.join(c);
        socket.data.room = c;

        socket.emit('joined', {
            code: c,
            host: room.host === socket.id
        });

        emitRoom(room);

        io.to(c).emit(
            'notice',
            `${name}님이 입장했습니다.`
        );
    });

    // 게임 시작
    socket.on('startGame', () => {
        const room = rooms.get(socket.data.room);

        if (!room) {
            return socket.emit(
                'errorMsg',
                '방 정보를 찾을 수 없습니다.'
            );
        }

        const player = room.players.find(
            p => p.id === socket.id
        );

        if (!player || room.host !== player.id) {
            return socket.emit(
                'errorMsg',
                '방장만 게임을 시작할 수 있습니다.'
            );
        }

        if (room.players.length < 2) {
            return socket.emit(
                'errorMsg',
                '2명 이상 모여야 시작할 수 있습니다.'
            );
        }

        if (room.started) return;

        room.started = true;
        room.roundRecorded = false;

        room.players.forEach(p => {
            p.alive = true;
        });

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

        // 이전 타이머 취소 후 새 타이머 시작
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
            return socket.emit(
                'errorMsg',
                '방장만 초기화할 수 있습니다.'
            );
        }

        endRound(room, false);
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

            if (alive.length) {
                const nextPlayer = alive[
                    Math.floor(Math.random() * alive.length)
                ];

                room.holder = nextPlayer.id;
                scheduleExplosion(room);

                io.to(c).emit(
                    'notice',
                    `💣 폭탄이 ${nextPlayer.name}님에게 이동했습니다!`
                );

            } else {
                room.holder = null;
            }
        }

        if (
            room.started &&
            room.players.filter(p => p.alive).length <= 1
        ) {
            endRound(room);

        } else {
            emitRoom(room);
        }

        io.to(c).emit(
            'notice',
            '플레이어가 나갔습니다.'
        );
    });
});

// 서버 시작
initDB()
    .then(() => {
        server.listen(PORT, '0.0.0.0', () => {
            console.log(`Server running on port ${PORT}`);
        });
    })
    .catch(err => {
        console.error('데이터베이스 초기화 실패:', err);
        process.exit(1);
    });
