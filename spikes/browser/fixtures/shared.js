const input = document.querySelector('#human-input');
const result = document.querySelector('#result');

input.addEventListener('keydown', (event) => {
  if (event.isTrusted && event.key === 'Enter' && input.value.trim()) {
    document.title = `Human: ${input.value}`;
  }
});

document.querySelector('#submit').addEventListener('click', () => {
  const message = `Agent submitted: ${input.value}`;
  result.textContent = message;
  document.title = message;
});
