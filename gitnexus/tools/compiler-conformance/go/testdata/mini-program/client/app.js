import { send as issue } from './send';
App({
  refresh() {
    wx.login({
      success() {
        issue({ method: 'POST', url: '/v1/items' });
      },
    });
  },
  retry: function () {
    wx.login({
      success() {
        issue({ method: 'POST', url: '/v1/items' });
      },
    });
  },
});
