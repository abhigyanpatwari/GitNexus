export function send(options) {
  return new Promise((resolve, reject) => {
    wx.request({ ...options, url: options.url, success: resolve, fail: reject });
  });
}
