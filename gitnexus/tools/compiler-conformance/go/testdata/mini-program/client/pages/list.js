const app = getApp();
Page({
  onLoad() {
    app.refresh();
  },
  onRetry() {
    app.retry();
  },
});
