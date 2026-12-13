self.addEventListener("push", (event) => {
  event.waitUntil(self.registration.showNotification("宝宝时光", {
    body: "你有一条新的家庭提醒，请打开应用查看。",
    icon: "/icon-192.png",
    tag: "babytime-reminder",
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow("/#bot"));
});
