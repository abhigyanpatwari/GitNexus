export function send(options) {
  return new Promise((resolve) => wx.request({ ...options, url: options.url, success: resolve }));
}
