import { send as issue } from './send';
App({
  refresh() {
    wx.login({
      success() {
        return issue({ method: 'POST', url: '/v1/items' }).catch(console.error);
      },
    });
  },
  retry: function () {
    wx.login({
      success() {
        return issue({ method: 'POST', url: '/v1/items' }).catch(console.error);
      },
    });
  },
});
