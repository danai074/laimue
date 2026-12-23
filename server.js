const express = require('express');
const mysql = require('mysql2');
const cors = require('cors');
const bodyParser = require('body-parser');
const os = require('os');

const app = express();
app.use(cors());
app.use(bodyParser.json({ limit: '1mb' }));
app.use(express.static(__dirname));

const db = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'laimue_db',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 50,
    connectTimeout: 10000,
    enableKeepAlive: true
});

let dbReady = false;
let dbRetryDelay = 1000;

function scheduleDatabaseRetry(error) {
    dbReady = false;
    console.error('เตรียมฐานข้อมูล MySQL ไม่สำเร็จ:', error);
    const retryDelay = dbRetryDelay;
    dbRetryDelay = Math.min(dbRetryDelay * 2, 30000);
    const retryTimer = setTimeout(initializeDatabase, retryDelay);
    if (typeof retryTimer.unref === 'function') retryTimer.unref();
}

function markDatabaseReady() {
    const wasReady = dbReady;
    dbReady = true;
    dbRetryDelay = 1000;
    if (!wasReady) console.log('เชื่อมต่อฐานข้อมูล MySQL และตรวจสอบตารางประวัติสำเร็จ!');
}

function initializeDatabase() {
    db.query(
        `CREATE TABLE IF NOT EXISTS translation_history (
            id INT NOT NULL AUTO_INCREMENT,
            user_id INT NOT NULL,
            recognized_text TEXT NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            KEY user_id (user_id),
            CONSTRAINT translation_history_user_fk
                FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
        (schemaError) => {
            if (schemaError) {
                scheduleDatabaseRetry(schemaError);
                return;
            }
            db.query("SHOW COLUMNS FROM translation_history LIKE 'title'", (columnError, columns) => {
                if (columnError) {
                    scheduleDatabaseRetry(columnError);
                    return;
                }
                if (columns.length) {
                    markDatabaseReady();
                    return;
                }
                db.query('ALTER TABLE translation_history ADD COLUMN title VARCHAR(100) NULL AFTER user_id', (alterError) => {
                    if (alterError) {
                        scheduleDatabaseRetry(alterError);
                        return;
                    }
                    markDatabaseReady();
                });
            });
        }
    );
}

initializeDatabase();

function databaseUnavailable(res) {
    if (dbReady) return false;
    res.status(503).json({ error: 'ฐานข้อมูลยังไม่พร้อมใช้งาน กรุณาตรวจสอบการเชื่อมต่อ MySQL' });
    return true;
}

function parseUserId(value) {
    const userId = Number(value);
    return Number.isSafeInteger(userId) && userId > 0 ? userId : null;
}

app.post('/api/login', (req, res) => {
    if (databaseUnavailable(res)) return;
    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    if (!/^[A-Za-z]{1,30}$/.test(username)) {
        return res.status(400).json({ error: 'ชื่อผู้ใช้ต้องเป็นตัวอักษรภาษาอังกฤษ 1-30 ตัวอักษร' });
    }

    db.query('INSERT IGNORE INTO users (username) VALUES (?)', [username], (err) => {
        if (err) {
            console.error('สร้างหรือค้นหาผู้ใช้ไม่สำเร็จ:', err);
            return res.status(500).json({ error: 'ไม่สามารถบันทึกชื่อผู้ใช้ลงฐานข้อมูลได้' });
        }
        db.query('SELECT id, username FROM users WHERE username = ?', [username], (selectErr, results) => {
            if (selectErr) {
                console.error('ค้นหาผู้ใช้ไม่สำเร็จ:', selectErr);
                return res.status(500).json({ error: 'ไม่สามารถค้นหาชื่อผู้ใช้ในฐานข้อมูลได้' });
            }
            if (results.length === 0) return res.status(500).json({ error: 'ไม่พบผู้ใช้หลังบันทึกข้อมูล' });
            res.json({ success: true, user: results[0] });
        });
    });
});

app.post('/api/history', (req, res) => {
    if (databaseUnavailable(res)) return;
    const userId = parseUserId(req.body.user_id);
    const text = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    if (!userId || !text) return res.status(400).json({ error: 'ต้องระบุผู้ใช้และข้อความที่ต้องการบันทึก' });

    db.query(
        'INSERT INTO translation_history (user_id, recognized_text) VALUES (?, ?)',
        [userId, text],
        (err, result) => {
            if (err) {
                console.error('บันทึกข้อมูลไม่สำเร็จ:', err);
                return res.status(500).json({ error: 'บันทึกประวัติลงฐานข้อมูลไม่สำเร็จ' });
            }
            db.query(
                'SELECT id, title, recognized_text, created_at FROM translation_history WHERE id = ? AND user_id = ?',
                [result.insertId, userId],
                (selectErr, rows) => {
                    if (selectErr) {
                        console.error('อ่านประวัติที่เพิ่งบันทึกไม่สำเร็จ:', selectErr);
                        return res.status(500).json({ error: 'บันทึกแล้วแต่ไม่สามารถอ่านประวัติกลับได้' });
                    }
                    res.status(201).json({ success: true, record: rows[0] });
                }
            );
        }
    );
});

app.patch('/api/history/:id', (req, res) => {
    if (databaseUnavailable(res)) return;
    const userId = parseUserId(req.body.user_id);
    const recordId = parseUserId(req.params.id);
    if (!userId || !recordId) return res.status(400).json({ error: 'ข้อมูลผู้ใช้หรือประวัติไม่ถูกต้อง' });
    if (typeof req.body.title !== 'string') return res.status(400).json({ error: 'ต้องระบุชื่อประวัติ' });
    const title = req.body.title.trim();
    if (title.length > 100) return res.status(400).json({ error: 'ชื่อประวัติต้องไม่เกิน 100 ตัวอักษร' });

    db.query(
        'UPDATE translation_history SET title = ? WHERE id = ? AND user_id = ?',
        [title || null, recordId, userId],
        (updateErr) => {
            if (updateErr) {
                console.error('แก้ไขชื่อประวัติไม่สำเร็จ:', updateErr);
                return res.status(500).json({ error: 'ไม่สามารถแก้ไขชื่อประวัติได้' });
            }
            db.query(
                'SELECT id, title FROM translation_history WHERE id = ? AND user_id = ?',
                [recordId, userId],
                (selectErr, rows) => {
                    if (selectErr) {
                        console.error('ตรวจสอบชื่อประวัติหลังแก้ไขไม่สำเร็จ:', selectErr);
                        return res.status(500).json({ error: 'บันทึกชื่อแล้วแต่ตรวจสอบกลับไม่ได้' });
                    }
                    if (!rows.length) return res.status(404).json({ error: 'ไม่พบประวัติของผู้ใช้นี้' });
                    res.json({ success: true, record: rows[0] });
                }
            );
        }
    );
});

app.get('/api/history', (req, res) => {
    if (databaseUnavailable(res)) return;
    const userId = parseUserId(req.query.user_id);
    const queryText = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const limitValue = Number(req.query.limit || 20);
    const offsetValue = Number(req.query.offset || 0);
    if (!userId) return res.status(400).json({ error: 'รหัสผู้ใช้ไม่ถูกต้อง' });
    if (queryText.length > 200) return res.status(400).json({ error: 'คำค้นหาต้องไม่เกิน 200 ตัวอักษร' });
    if (!Number.isInteger(limitValue) || limitValue < 1 || limitValue > 100 ||
        !Number.isInteger(offsetValue) || offsetValue < 0 || offsetValue > 1000000) {
        return res.status(400).json({ error: 'ช่วงหน้าประวัติไม่ถูกต้อง' });
    }

    const where = queryText
        ? 'user_id = ? AND (INSTR(recognized_text, ?) > 0 OR INSTR(COALESCE(title, \'\'), ?) > 0)'
        : 'user_id = ?';
    const params = queryText ? [userId, queryText, queryText] : [userId];
    db.query(`SELECT COUNT(*) AS total FROM translation_history WHERE ${where}`, params, (countErr, countRows) => {
        if (countErr) {
            console.error('นับประวัติไม่สำเร็จ:', countErr);
            return res.status(500).json({ error: 'ค้นหาประวัติในฐานข้อมูลไม่สำเร็จ' });
        }
        db.query(
            `SELECT id, title, recognized_text, created_at FROM translation_history WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
            [...params, limitValue, offsetValue],
            (err, rows) => {
                if (err) {
                    console.error('ดึงประวัติไม่สำเร็จ:', err);
                    return res.status(500).json({ error: 'ดึงประวัติจากฐานข้อมูลไม่สำเร็จ' });
                }
                res.json({ records: rows, total: countRows[0].total, limit: limitValue, offset: offsetValue });
            }
        );
    });
});

app.delete('/api/history', (req, res) => {
    if (databaseUnavailable(res)) return;
    const userId = parseUserId(req.query.user_id);
    if (!userId) return res.status(400).json({ error: 'รหัสผู้ใช้ไม่ถูกต้อง' });

    db.query('DELETE FROM translation_history WHERE user_id = ?', [userId], (err, result) => {
        if (err) {
            console.error('ล้างประวัติไม่สำเร็จ:', err);
            return res.status(500).json({ error: 'ล้างประวัติในฐานข้อมูลไม่สำเร็จ' });
        }
        res.json({ success: true, deleted: result.affectedRows });
    });
});

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || '0.0.0.0';
app.listen(port, host, () => {
    console.log(`Backend Server กำลังทำงานที่ http://localhost:${port}`);
    if (host === '0.0.0.0' || host === '::') {
        const interfaces = os.networkInterfaces();
        const addresses = [];
        for (const name of Object.keys(interfaces)) {
            for (const address of interfaces[name] || []) {
                if (!address.internal && (address.family === 'IPv4' || address.family === 4)) {
                    addresses.push(address.address);
                }
            }
        }
        for (const address of new Set(addresses)) {
            console.log(`เปิดจากอุปกรณ์อื่นในเครือข่ายเดียวกัน: http://${address}:${port}`);
        }
    }
});