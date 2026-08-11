'use strict';

const { loadEnv } = require('./env');
loadEnv();

const mysql = require('mysql2/promise');
const crypto = require('crypto');
const { promisify } = require('util');

const scryptAsync = promisify(crypto.scrypt);

function databaseName() {
  const name = String(process.env.DB_NAME || 'libtrack_db');
  if (!/^[A-Za-z0-9_]+$/.test(name)) {
    throw new Error('DB_NAME may only contain letters, numbers, and underscores.');
  }
  return name;
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derivedKey = await scryptAsync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${derivedKey.toString('hex')}`;
}

async function main() {
  const dbName = databaseName();
  const baseConfig = {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    multipleStatements: false
  };

  const admin = await mysql.createConnection(baseConfig);
  await admin.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await admin.end();

  const connection = await mysql.createConnection({ ...baseConfig, database: dbName });

  await connection.query(`CREATE TABLE IF NOT EXISTS users (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(50) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    full_name VARCHAR(120) NOT NULL,
    student_number VARCHAR(50) NULL UNIQUE,
    section VARCHAR(80) NULL,
    role ENUM('student', 'librarian') NOT NULL DEFAULT 'student',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB`);

  await connection.query(`CREATE TABLE IF NOT EXISTS books (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    accession_number VARCHAR(50) NOT NULL UNIQUE,
    title VARCHAR(200) NOT NULL,
    author VARCHAR(150) NULL,
    category VARCHAR(80) NOT NULL,
    total_copies INT UNSIGNED NOT NULL DEFAULT 1,
    available_copies INT UNSIGNED NOT NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB`);

  await connection.query(`CREATE TABLE IF NOT EXISTS borrowings (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    book_id INT UNSIGNED NOT NULL,
    borrowed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    due_date DATE NOT NULL,
    returned_at DATETIME NULL,
    status ENUM('borrowed', 'returned') NOT NULL DEFAULT 'borrowed',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_borrowings_user FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT fk_borrowings_book FOREIGN KEY (book_id) REFERENCES books(id) ON UPDATE CASCADE ON DELETE RESTRICT,
    INDEX idx_borrowings_user_status (user_id, status),
    INDEX idx_borrowings_book_status (book_id, status),
    INDEX idx_borrowings_due_status (due_date, status)
  ) ENGINE=InnoDB`);

  await connection.query(`CREATE TABLE IF NOT EXISTS api_sessions (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    expires_at DATETIME NOT NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
    INDEX idx_sessions_expiry (expires_at)
  ) ENGINE=InnoDB`);

  const studentAccounts = [
    ['student1', 'Juan Dela Cruz', '2026-0001', 'ICT 12-1'],
    ['student2', 'Maria Santos', '2026-0002', 'ICT 12-1'],
    ['student3', 'Carlo Reyes', '2026-0003', 'ICT 12-2'],
    ['student4', 'Angela Garcia', '2026-0004', 'ICT 12-2'],
    ['student5', 'Joshua Mendoza', '2026-0005', 'ICT 12-3']
  ];

  for (const [username, fullName, studentNumber, section] of studentAccounts) {
    const passwordHash = await hashPassword('student123');
    await connection.execute(
      `INSERT IGNORE INTO users (username, password_hash, full_name, student_number, section, role)
       VALUES (?, ?, ?, ?, ?, 'student')`,
      [username, passwordHash, fullName, studentNumber, section]
    );
  }

  const librarianAccounts = [
    ['librarian', 'School Librarian'],
    ['librarian2', 'Assistant Librarian']
  ];

  for (const [username, fullName] of librarianAccounts) {
    const passwordHash = await hashPassword('admin123');
    await connection.execute(
      `INSERT IGNORE INTO users (username, password_hash, full_name, student_number, section, role)
       VALUES (?, ?, ?, NULL, NULL, 'librarian')`,
      [username, passwordHash, fullName]
    );
  }

  const books = [
    ['ICP-FIC-001', 'Noli Me Tangere', 'Jose Rizal', 'Fiction', 3, 3],
    ['ICP-SCI-001', 'General Biology', 'Various Authors', 'Science', 4, 4],
    ['ICP-MAT-001', 'Basic Calculus', 'Various Authors', 'Mathematics', 2, 2],
    ['ICP-HIS-001', 'Philippine History', 'Various Authors', 'History', 3, 3],
    ['ICP-COM-001', 'Introduction to Programming', 'Various Authors', 'Computer', 5, 5]
  ];

  for (const book of books) {
    await connection.execute(
      `INSERT IGNORE INTO books
       (accession_number, title, author, category, total_copies, available_copies)
       VALUES (?, ?, ?, ?, ?, ?)`,
      book
    );
  }

  await connection.query('DELETE FROM api_sessions WHERE expires_at <= NOW()');
  await connection.end();

  console.log('Libtrack setup complete. Existing records were preserved.');
  console.log('5 student accounts ready: student1 to student5 / student123');
  console.log('2 librarian accounts ready: librarian and librarian2 / admin123');
}

main().catch((error) => {
  console.error('Setup failed:', error.message);
  process.exitCode = 1;
});
