'use strict';

const { loadEnv } = require('./env');
loadEnv();

const express = require('express');
const mysql = require('mysql2/promise');
const crypto = require('crypto');
const { promisify } = require('util');
const path = require('path');

const scryptAsync = promisify(crypto.scrypt);
const app = express();
const PORT = Number(process.env.PORT || 3000);
const SESSION_HOURS = Math.max(1, Number(process.env.SESSION_HOURS || 12));

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'libtrack_db',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  charset: 'utf8mb4'
});

app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, 'public')));

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function text(value, max = 255) {
  return String(value ?? '').trim().slice(0, max);
}

function todayISO() {
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function validDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : todayISO();
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derivedKey = await scryptAsync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${derivedKey.toString('hex')}`;
}

async function verifyPassword(password, storedValue) {
  const [algorithm, saltHex, hashHex] = String(storedValue || '').split('$');
  if (algorithm !== 'scrypt' || !saltHex || !hashHex) return false;
  try {
    const expected = Buffer.from(hashHex, 'hex');
    const actual = await scryptAsync(password, Buffer.from(saltHex, 'hex'), expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function safeUser(row) {
  return {
    id: Number(row.id),
    username: row.username,
    fullName: row.full_name,
    studentNumber: row.student_number,
    section: row.section,
    role: row.role
  };
}

const requireAuth = asyncRoute(async (req, res, next) => {
  const authHeader = req.get('authorization') || '';
  const [scheme, token] = authHeader.split(' ');
  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ message: 'Please log in first.' });
  }

  const tokenHash = hashToken(token);
  const [rows] = await pool.execute(
    `SELECT u.id, u.username, u.full_name, u.student_number, u.section, u.role
     FROM api_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > NOW()
     LIMIT 1`,
    [tokenHash]
  );

  if (!rows.length) {
    return res.status(401).json({ message: 'Your session expired. Please log in again.' });
  }

  req.user = rows[0];
  req.tokenHash = tokenHash;
  next();
});

function requireRole(role) {
  return (req, res, next) => {
    if (req.user.role !== role) {
      return res.status(403).json({ message: `${role === 'librarian' ? 'Librarian' : 'Student'} access is required.` });
    }
    next();
  };
}

async function checkoutBook({ userId, bookId, borrowDate }) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [users] = await connection.execute(
      `SELECT id, full_name, role FROM users WHERE id = ? FOR UPDATE`,
      [userId]
    );
    if (!users.length || users[0].role !== 'student') {
      const error = new Error('Student account not found.');
      error.status = 404;
      throw error;
    }

    const [books] = await connection.execute(
      `SELECT id, title, available_copies FROM books WHERE id = ? FOR UPDATE`,
      [bookId]
    );
    if (!books.length) {
      const error = new Error('Book not found.');
      error.status = 404;
      throw error;
    }
    if (Number(books[0].available_copies) < 1) {
      const error = new Error('No available copy of this book.');
      error.status = 409;
      throw error;
    }

    const [existing] = await connection.execute(
      `SELECT id FROM borrowings
       WHERE user_id = ? AND book_id = ? AND status = 'borrowed'
       LIMIT 1`,
      [userId, bookId]
    );
    if (existing.length) {
      const error = new Error('This student already has an active copy of this book.');
      error.status = 409;
      throw error;
    }

    const date = validDate(borrowDate);
    await connection.execute(
      `INSERT INTO borrowings (user_id, book_id, borrowed_at, due_date)
       VALUES (?, ?, ?, DATE_ADD(?, INTERVAL 7 DAY))`,
      [userId, bookId, date, date]
    );
    await connection.execute(
      `UPDATE books SET available_copies = available_copies - 1
       WHERE id = ? AND available_copies > 0`,
      [bookId]
    );

    await connection.commit();
    return {
      title: books[0].title,
      studentName: users[0].full_name,
      dueDate: new Date(`${date}T00:00:00`).toISOString().slice(0, 10)
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function returnBorrowing({ borrowingId, userId = null }) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const params = [borrowingId];
    let ownerClause = '';
    if (userId !== null) {
      ownerClause = 'AND br.user_id = ?';
      params.push(userId);
    }

    const [rows] = await connection.execute(
      `SELECT br.id, br.book_id, br.status, b.title
       FROM borrowings br
       JOIN books b ON b.id = br.book_id
       WHERE br.id = ? ${ownerClause}
       FOR UPDATE`,
      params
    );

    if (!rows.length) {
      const error = new Error('Borrowing record not found.');
      error.status = 404;
      throw error;
    }
    if (rows[0].status === 'returned') {
      const error = new Error('This book is already returned.');
      error.status = 409;
      throw error;
    }

    await connection.execute(
      `UPDATE borrowings SET status = 'returned', returned_at = NOW() WHERE id = ?`,
      [borrowingId]
    );
    await connection.execute(
      `UPDATE books
       SET available_copies = LEAST(total_copies, available_copies + 1)
       WHERE id = ?`,
      [rows[0].book_id]
    );

    await connection.commit();
    return rows[0].title;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

app.get('/api/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({ ok: true, message: 'Libtrack backend and database are connected.' });
}));

app.post('/api/login', asyncRoute(async (req, res) => {
  const username = text(req.body.username, 50);
  const password = String(req.body.password || '');
  if (!username || !password) {
    return res.status(400).json({ message: 'Username and password are required.' });
  }

  const [rows] = await pool.execute(
    `SELECT id, username, password_hash, full_name, student_number, section, role
     FROM users WHERE username = ? LIMIT 1`,
    [username]
  );
  if (!rows.length || !(await verifyPassword(password, rows[0].password_hash))) {
    return res.status(401).json({ message: 'Invalid username or password.' });
  }

  await pool.execute('DELETE FROM api_sessions WHERE expires_at <= NOW()');
  const rawToken = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 60 * 60 * 1000);
  await pool.execute(
    `INSERT INTO api_sessions (user_id, token_hash, expires_at)
     VALUES (?, ?, ?)`,
    [rows[0].id, hashToken(rawToken), expiresAt]
  );

  res.json({ message: 'Login successful.', token: rawToken, user: safeUser(rows[0]) });
}));

app.post('/api/logout', requireAuth, asyncRoute(async (req, res) => {
  await pool.execute('DELETE FROM api_sessions WHERE token_hash = ?', [req.tokenHash]);
  res.json({ message: 'Logged out.' });
}));

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ user: safeUser(req.user) });
});

app.get('/api/books', requireAuth, asyncRoute(async (req, res) => {
  const search = text(req.query.search, 100);
  const category = text(req.query.category, 80);
  const availableOnly = String(req.query.available || '') === 'true';
  const clauses = [];
  const params = [];

  if (search) {
    clauses.push('(title LIKE ? OR author LIKE ? OR accession_number LIKE ? OR category LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like, like);
  }
  if (category) {
    clauses.push('category = ?');
    params.push(category);
  }
  if (availableOnly) clauses.push('available_copies > 0');

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const [rows] = await pool.execute(
    `SELECT id, accession_number AS accessionNumber, title, author, category,
            total_copies AS totalCopies, available_copies AS availableCopies
     FROM books ${where}
     ORDER BY title ASC`,
    params
  );
  res.json({ books: rows });
}));

app.get('/api/categories', requireAuth, asyncRoute(async (_req, res) => {
  const [rows] = await pool.query('SELECT DISTINCT category FROM books ORDER BY category ASC');
  res.json({ categories: rows.map((row) => row.category) });
}));

app.get('/api/student/summary', requireAuth, requireRole('student'), asyncRoute(async (req, res) => {
  const [[bookRows], [loanRows]] = await Promise.all([
    pool.query(`SELECT COUNT(*) AS titles, COALESCE(SUM(available_copies), 0) AS availableCopies FROM books`),
    pool.execute(
      `SELECT
         SUM(CASE WHEN status = 'borrowed' THEN 1 ELSE 0 END) AS active,
         SUM(CASE WHEN status = 'borrowed' AND due_date < CURDATE() THEN 1 ELSE 0 END) AS overdue,
         SUM(CASE WHEN status = 'returned' THEN 1 ELSE 0 END) AS returned
       FROM borrowings WHERE user_id = ?`,
      [req.user.id]
    )
  ]);

  res.json({
    summary: {
      titles: Number(bookRows[0].titles || 0),
      availableCopies: Number(bookRows[0].availableCopies || 0),
      active: Number(loanRows[0].active || 0),
      overdue: Number(loanRows[0].overdue || 0),
      returned: Number(loanRows[0].returned || 0)
    }
  });
}));

app.get('/api/my-borrowings', requireAuth, requireRole('student'), asyncRoute(async (req, res) => {
  const [rows] = await pool.execute(
    `SELECT br.id, br.status, b.id AS bookId, b.accession_number AS accessionNumber,
            b.title, b.author, b.category,
            DATE_FORMAT(br.borrowed_at, '%Y-%m-%d') AS borrowedAt,
            DATE_FORMAT(br.due_date, '%Y-%m-%d') AS dueDate,
            DATE_FORMAT(br.returned_at, '%Y-%m-%d %H:%i') AS returnedAt,
            (br.status = 'borrowed' AND br.due_date < CURDATE()) AS isOverdue
     FROM borrowings br
     JOIN books b ON b.id = br.book_id
     WHERE br.user_id = ?
     ORDER BY CASE WHEN br.status = 'borrowed' THEN 0 ELSE 1 END,
              br.due_date ASC, br.created_at DESC`,
    [req.user.id]
  );
  res.json({ borrowings: rows });
}));

app.post('/api/borrowings', requireAuth, requireRole('student'), asyncRoute(async (req, res) => {
  const bookId = Number(req.body.bookId);
  if (!Number.isInteger(bookId) || bookId < 1) {
    return res.status(400).json({ message: 'Please select a valid book.' });
  }
  const result = await checkoutBook({
    userId: Number(req.user.id),
    bookId,
    borrowDate: text(req.body.borrowDate, 10)
  });
  res.status(201).json({ message: `“${result.title}” was borrowed successfully and is due in 7 days.` });
}));

app.post('/api/returns', requireAuth, requireRole('student'), asyncRoute(async (req, res) => {
  const borrowingId = Number(req.body.borrowingId);
  if (!Number.isInteger(borrowingId) || borrowingId < 1) {
    return res.status(400).json({ message: 'Please select a valid borrowing record.' });
  }
  const title = await returnBorrowing({ borrowingId, userId: Number(req.user.id) });
  res.json({ message: `“${title}” was returned successfully.` });
}));

app.get('/api/librarian/stats', requireAuth, requireRole('librarian'), asyncRoute(async (_req, res) => {
  const [[bookRows], [loanRows], [studentRows]] = await Promise.all([
    pool.query(`SELECT COUNT(*) AS titles,
                       COALESCE(SUM(total_copies), 0) AS totalCopies,
                       COALESCE(SUM(available_copies), 0) AS availableCopies
                FROM books`),
    pool.query(`SELECT
                  SUM(CASE WHEN status = 'borrowed' THEN 1 ELSE 0 END) AS active,
                  SUM(CASE WHEN status = 'borrowed' AND due_date < CURDATE() THEN 1 ELSE 0 END) AS overdue,
                  SUM(CASE WHEN status = 'returned' THEN 1 ELSE 0 END) AS returned
                FROM borrowings`),
    pool.query(`SELECT COUNT(*) AS students FROM users WHERE role = 'student'`)
  ]);

  res.json({
    stats: {
      titles: Number(bookRows[0].titles || 0),
      totalCopies: Number(bookRows[0].totalCopies || 0),
      availableCopies: Number(bookRows[0].availableCopies || 0),
      active: Number(loanRows[0].active || 0),
      overdue: Number(loanRows[0].overdue || 0),
      returned: Number(loanRows[0].returned || 0),
      students: Number(studentRows[0].students || 0)
    }
  });
}));

app.post('/api/books', requireAuth, requireRole('librarian'), asyncRoute(async (req, res) => {
  const accessionNumber = text(req.body.accessionNumber, 50);
  const title = text(req.body.title, 200);
  const author = text(req.body.author, 150);
  const category = text(req.body.category, 80);
  const totalCopies = Number(req.body.totalCopies);

  if (!accessionNumber || !title || !category || !Number.isInteger(totalCopies) || totalCopies < 1) {
    return res.status(400).json({ message: 'Complete the required book fields and enter at least one copy.' });
  }

  try {
    const [result] = await pool.execute(
      `INSERT INTO books (accession_number, title, author, category, total_copies, available_copies)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [accessionNumber, title, author || null, category, totalCopies, totalCopies]
    );
    res.status(201).json({ message: 'Book added successfully.', bookId: result.insertId });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'That accession number already exists.' });
    throw error;
  }
}));

app.put('/api/books/:id', requireAuth, requireRole('librarian'), asyncRoute(async (req, res) => {
  const bookId = Number(req.params.id);
  const accessionNumber = text(req.body.accessionNumber, 50);
  const title = text(req.body.title, 200);
  const author = text(req.body.author, 150);
  const category = text(req.body.category, 80);
  const totalCopies = Number(req.body.totalCopies);

  if (!Number.isInteger(bookId) || bookId < 1 || !accessionNumber || !title || !category || !Number.isInteger(totalCopies) || totalCopies < 1) {
    return res.status(400).json({ message: 'Please provide valid book information.' });
  }

  const [rows] = await pool.execute(
    'SELECT total_copies, available_copies FROM books WHERE id = ? LIMIT 1',
    [bookId]
  );
  if (!rows.length) return res.status(404).json({ message: 'Book not found.' });

  const borrowedCopies = Number(rows[0].total_copies) - Number(rows[0].available_copies);
  if (totalCopies < borrowedCopies) {
    return res.status(409).json({ message: `${borrowedCopies} copies are currently borrowed, so total copies cannot be lower than that.` });
  }

  try {
    await pool.execute(
      `UPDATE books
       SET accession_number = ?, title = ?, author = ?, category = ?,
           total_copies = ?, available_copies = ?
       WHERE id = ?`,
      [accessionNumber, title, author || null, category, totalCopies, totalCopies - borrowedCopies, bookId]
    );
    res.json({ message: 'Book updated successfully.' });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'That accession number is already used by another book.' });
    throw error;
  }
}));

app.delete('/api/books/:id', requireAuth, requireRole('librarian'), asyncRoute(async (req, res) => {
  const bookId = Number(req.params.id);
  if (!Number.isInteger(bookId) || bookId < 1) return res.status(400).json({ message: 'Invalid book ID.' });

  const [[history]] = await pool.execute('SELECT COUNT(*) AS count FROM borrowings WHERE book_id = ?', [bookId]);
  if (Number(history.count) > 0) {
    return res.status(409).json({ message: 'This book has borrowing history and cannot be deleted. Edit it instead.' });
  }

  const [result] = await pool.execute('DELETE FROM books WHERE id = ?', [bookId]);
  if (!result.affectedRows) return res.status(404).json({ message: 'Book not found.' });
  res.json({ message: 'Book deleted successfully.' });
}));

app.get('/api/librarian/students', requireAuth, requireRole('librarian'), asyncRoute(async (req, res) => {
  const search = text(req.query.search, 100);
  const params = [];
  let where = `WHERE u.role = 'student'`;
  if (search) {
    where += ' AND (u.full_name LIKE ? OR u.username LIKE ? OR u.student_number LIKE ? OR u.section LIKE ?)';
    const like = `%${search}%`;
    params.push(like, like, like, like);
  }

  const [rows] = await pool.execute(
    `SELECT u.id, u.username, u.full_name AS fullName,
            u.student_number AS studentNumber, u.section,
            COUNT(br.id) AS totalBorrowings,
            SUM(CASE WHEN br.status = 'borrowed' THEN 1 ELSE 0 END) AS activeBorrowings
     FROM users u
     LEFT JOIN borrowings br ON br.user_id = u.id
     ${where}
     GROUP BY u.id, u.username, u.full_name, u.student_number, u.section
     ORDER BY u.full_name ASC`,
    params
  );
  res.json({ students: rows });
}));

app.post('/api/librarian/students', requireAuth, requireRole('librarian'), asyncRoute(async (req, res) => {
  const username = text(req.body.username, 50);
  const password = String(req.body.password || '');
  const fullName = text(req.body.fullName, 120);
  const studentNumber = text(req.body.studentNumber, 50);
  const section = text(req.body.section, 80);

  if (!/^[A-Za-z0-9._-]{3,50}$/.test(username)) {
    return res.status(400).json({ message: 'Username must be 3–50 characters and may use letters, numbers, dot, dash, or underscore.' });
  }
  if (password.length < 6 || !fullName || !studentNumber || !section) {
    return res.status(400).json({ message: 'Complete all student fields and use a password with at least 6 characters.' });
  }

  try {
    const passwordHash = await hashPassword(password);
    const [result] = await pool.execute(
      `INSERT INTO users (username, password_hash, full_name, student_number, section, role)
       VALUES (?, ?, ?, ?, ?, 'student')`,
      [username, passwordHash, fullName, studentNumber, section]
    );
    res.status(201).json({ message: 'Student account created successfully.', studentId: result.insertId });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'Username or student number already exists.' });
    throw error;
  }
}));

app.put('/api/librarian/students/:id', requireAuth, requireRole('librarian'), asyncRoute(async (req, res) => {
  const studentId = Number(req.params.id);
  const username = text(req.body.username, 50);
  const password = String(req.body.password || '');
  const fullName = text(req.body.fullName, 120);
  const studentNumber = text(req.body.studentNumber, 50);
  const section = text(req.body.section, 80);

  if (!Number.isInteger(studentId) || studentId < 1 || !/^[A-Za-z0-9._-]{3,50}$/.test(username) || !fullName || !studentNumber || !section) {
    return res.status(400).json({ message: 'Please provide valid student information.' });
  }
  if (password && password.length < 6) {
    return res.status(400).json({ message: 'New password must have at least 6 characters.' });
  }

  const [exists] = await pool.execute(`SELECT id FROM users WHERE id = ? AND role = 'student'`, [studentId]);
  if (!exists.length) return res.status(404).json({ message: 'Student not found.' });

  try {
    if (password) {
      const passwordHash = await hashPassword(password);
      await pool.execute(
        `UPDATE users SET username = ?, full_name = ?, student_number = ?, section = ?, password_hash = ?
         WHERE id = ? AND role = 'student'`,
        [username, fullName, studentNumber, section, passwordHash, studentId]
      );
      await pool.execute('DELETE FROM api_sessions WHERE user_id = ?', [studentId]);
    } else {
      await pool.execute(
        `UPDATE users SET username = ?, full_name = ?, student_number = ?, section = ?
         WHERE id = ? AND role = 'student'`,
        [username, fullName, studentNumber, section, studentId]
      );
    }
    res.json({ message: 'Student account updated successfully.' });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'Username or student number is already used.' });
    throw error;
  }
}));

app.delete('/api/librarian/students/:id', requireAuth, requireRole('librarian'), asyncRoute(async (req, res) => {
  const studentId = Number(req.params.id);
  if (!Number.isInteger(studentId) || studentId < 1) return res.status(400).json({ message: 'Invalid student ID.' });

  const [[history]] = await pool.execute('SELECT COUNT(*) AS count FROM borrowings WHERE user_id = ?', [studentId]);
  if (Number(history.count) > 0) {
    return res.status(409).json({ message: 'This student has borrowing history and cannot be deleted. Edit the account instead.' });
  }

  const [result] = await pool.execute(`DELETE FROM users WHERE id = ? AND role = 'student'`, [studentId]);
  if (!result.affectedRows) return res.status(404).json({ message: 'Student not found.' });
  res.json({ message: 'Student account deleted successfully.' });
}));

app.get('/api/librarian/borrowings', requireAuth, requireRole('librarian'), asyncRoute(async (req, res) => {
  const search = text(req.query.search, 100);
  const status = text(req.query.status, 20) || 'all';
  const category = text(req.query.category, 80);
  const clauses = [];
  const params = [];

  if (search) {
    clauses.push('(u.full_name LIKE ? OR u.student_number LIKE ? OR u.section LIKE ? OR b.title LIKE ? OR b.accession_number LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like, like, like);
  }
  if (status === 'borrowed' || status === 'returned') {
    clauses.push('br.status = ?');
    params.push(status);
  } else if (status === 'overdue') {
    clauses.push(`br.status = 'borrowed' AND br.due_date < CURDATE()`);
  }
  if (category) {
    clauses.push('b.category = ?');
    params.push(category);
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const [rows] = await pool.execute(
    `SELECT br.id, br.status, br.user_id AS userId, br.book_id AS bookId,
            u.full_name AS fullName, u.student_number AS studentNumber, u.section,
            b.accession_number AS accessionNumber, b.title, b.author, b.category,
            DATE_FORMAT(br.borrowed_at, '%Y-%m-%d') AS borrowedAt,
            DATE_FORMAT(br.due_date, '%Y-%m-%d') AS dueDate,
            DATE_FORMAT(br.returned_at, '%Y-%m-%d %H:%i') AS returnedAt,
            (br.status = 'borrowed' AND br.due_date < CURDATE()) AS isOverdue
     FROM borrowings br
     JOIN users u ON u.id = br.user_id
     JOIN books b ON b.id = br.book_id
     ${where}
     ORDER BY CASE WHEN br.status = 'borrowed' THEN 0 ELSE 1 END,
              br.due_date ASC, br.created_at DESC`,
    params
  );
  res.json({ borrowings: rows });
}));

app.post('/api/librarian/borrowings', requireAuth, requireRole('librarian'), asyncRoute(async (req, res) => {
  const userId = Number(req.body.userId);
  const bookId = Number(req.body.bookId);
  if (!Number.isInteger(userId) || userId < 1 || !Number.isInteger(bookId) || bookId < 1) {
    return res.status(400).json({ message: 'Select a valid student and book.' });
  }
  const result = await checkoutBook({ userId, bookId, borrowDate: text(req.body.borrowDate, 10) });
  res.status(201).json({ message: `“${result.title}” was checked out to ${result.studentName}.` });
}));

app.post('/api/librarian/borrowings/:id/return', requireAuth, requireRole('librarian'), asyncRoute(async (req, res) => {
  const borrowingId = Number(req.params.id);
  if (!Number.isInteger(borrowingId) || borrowingId < 1) {
    return res.status(400).json({ message: 'Invalid borrowing record.' });
  }
  const title = await returnBorrowing({ borrowingId });
  res.json({ message: `“${title}” was marked as returned.` });
}));

app.use('/api', (_req, res) => {
  res.status(404).json({ message: 'API route not found.' });
});

app.use((error, _req, res, _next) => {
  console.error(error);
  if (error.status) return res.status(error.status).json({ message: error.message });
  if (error.code === 'ECONNREFUSED') {
    return res.status(503).json({ message: 'MySQL is not running. Start UniServerZ/MySQL first.' });
  }
  if (error.code === 'ER_BAD_DB_ERROR') {
    return res.status(503).json({ message: 'Database not found. Run npm run setup first.' });
  }
  if (error.code === 'ER_NO_SUCH_TABLE') {
    return res.status(503).json({ message: 'Database tables are incomplete. Run npm run setup.' });
  }
  if (error.code === 'ER_ACCESS_DENIED_ERROR') {
    return res.status(503).json({ message: 'MySQL login failed. Check DB_USER and DB_PASSWORD in .env.' });
  }
  res.status(500).json({ message: 'Unexpected server error. Check the terminal for details.' });
});

async function start() {
  try {
    await pool.query('SELECT 1');
    app.listen(PORT, () => {
      console.log(`Libtrack is running at http://localhost:${PORT}`);
      console.log('Database connection successful.');
    });
  } catch (error) {
    console.error('Libtrack could not start:', error.message);
    console.error('Check MySQL, your .env credentials, and run: npm run setup');
    process.exitCode = 1;
  }
}

start();
