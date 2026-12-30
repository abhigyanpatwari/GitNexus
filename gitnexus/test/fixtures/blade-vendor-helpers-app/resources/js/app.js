// A front-end function that happens to share the name; it is JavaScript,
// so it cannot replace PHP's view().
export function view(name) {
  return document.querySelector(`[data-view="${name}"]`);
}
