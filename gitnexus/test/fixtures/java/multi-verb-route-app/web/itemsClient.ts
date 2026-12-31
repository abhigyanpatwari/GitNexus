import axios from 'axios';

// The default GET and explicit POST share a URL but reach different handlers.
export async function loadItems() {
  const res = await fetch('/api/items');
  return res.json();
}

export async function addItem() {
  const res = await fetch('/api/items', { method: 'POST' });
  return res.json();
}

export function checkItems() {
  return axios.head('/api/items');
}

export async function requestItems(options: RequestInit) {
  const res = await fetch('/api/items', options);
  return res.json();
}

export async function loadWidgets() {
  const res = await fetch('/api/widgets');
  return res.json();
}
