const app = getApp();
Page({
  onLoad() {
    app.refresh();
  },
  onRetry() {
    app.retry();
  },
  onRepeat() {
    return [app.refresh(), app.refresh()];
  },
});
