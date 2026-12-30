function request(options) {
  return options.url;
}
request({ url: '/v1/items', method: 'GET' });
function override(options) {
  const method = 'POST';
  wx.request({ ...options, method, url: options.url });
}
override({ url: '/v1/items', method: 'GET' });
function fake(wx) {
  wx.request({ url: '/v1/items' });
}
fake({ request });
