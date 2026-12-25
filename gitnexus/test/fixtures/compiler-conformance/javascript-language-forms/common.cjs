function record() { return 1n; }
function consume() { return record(); }
module.exports = { consume };
