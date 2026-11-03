// Notifications are stored as a kind + data so the browser can phrase them in either language.
export function notify(db, userId, kind, data) {
  db.prepare('INSERT INTO notifications (user_id, kind, data) VALUES (?, ?, ?)')
    .run(userId, kind, JSON.stringify(data));
}

export function notifyAdmins(db, kind, data) {
  for (const { id } of db.prepare("SELECT id FROM users WHERE role = 'admin'").all()) notify(db, id, kind, data);
}
