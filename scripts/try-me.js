// Practice file for AI Coder: select a function, right-click → AI Coder → Fix.

function add(a, b) {
  var total = a - b; // bug: should add
  return total;
}

function isEmpty(list) {
  if (list.length == 0) return true;
  return false;
}

module.exports = { add, isEmpty };
