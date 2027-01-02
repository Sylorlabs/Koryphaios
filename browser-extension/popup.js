const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const status = document.querySelector('[role=status]');
const form = document.querySelector('form');
const controls = document.querySelector('div');
const input = document.querySelector('input');
const request = (type, link) =>
  chrome.runtime.sendMessage({ type, tabId: tab.id, link, origin: new URL(tab.url).origin });
if (!tab?.id || !/^https?:\/\//.test(tab.url ?? '')) {
  status.textContent = 'Choose an HTTP or HTTPS page.';
} else {
  document.querySelector('#site').textContent = new URL(tab.url).origin;
  function show(connected) {
    controls.hidden = !connected;
    form.hidden = connected;
    status.textContent = connected ? 'Sharing this document.' : '';
  }
  show(await request('status'));
  form.onsubmit = async (event) => {
    event.preventDefault();
    const link = input.value.trim();
    input.value = '';
    form.querySelector('button').disabled = true;
    try {
      if (await request('connect', link)) show(true);
      else status.textContent = 'Unable to connect. Copy a fresh link and try again.';
    } finally {
      form.querySelector('button').disabled = false;
    }
  };
  document.querySelector('#open').onclick = async () => {
    if (!(await request('open'))) status.textContent = 'Unable to open chat.';
  };
  document.querySelector('#stop').onclick = async () => {
    const stopped = await request('stop');
    show(false);
    status.textContent = stopped
      ? 'Disconnected.'
      : 'Disconnected locally. Check the chat to confirm it stopped.';
  };
}
