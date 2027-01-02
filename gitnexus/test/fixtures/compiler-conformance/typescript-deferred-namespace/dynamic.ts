export async function deferred() {
  const library = await import.defer('./api.js');
  return library.draw();
}
