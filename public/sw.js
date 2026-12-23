self.addEventListener('push', e => {
  let d = { title: 'Celestial Executive', body: 'New message in the executive chat', url: '/' };
  try { d = { ...d, ...e.data.json() }; } catch {}
  e.waitUntil(self.registration.showNotification(d.title, { body: d.body, icon: '/manifest.json', tag: 'ce-chat', renotify: true, vibrate: [120, 60, 120], data: { url: d.url } }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) if ('focus' in c) return c.focus();
    return clients.openWindow(e.notification.data.url || '/');
  }));
});
