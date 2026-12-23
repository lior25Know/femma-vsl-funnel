// 🎙️ Hebrew dictation into the "✨ בקשה מ-Claude" box (Chrome Web Speech API, he-IL).
// The user speaks notes on a block; the text lands in #askText and is sent as usual.
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const btn = document.getElementById('micBtn');
const box = document.getElementById('askText');
if (!SR || !btn || !box) {
  if (btn) { btn.disabled = true; btn.title = 'ההקלטה עובדת רק בכרום'; }
} else {
  let rec = null, base = '';
  const stop = () => { if (rec) rec.stop(); };
  const setUi = (on) => { btn.textContent = on ? '⏹️ עצור הקלטה' : '🎙️ הקלט'; btn.classList.toggle('rec', on); };
  btn.addEventListener('click', () => {
    if (rec) return stop();
    rec = new SR();
    rec.lang = 'he-IL'; rec.continuous = true; rec.interimResults = true;
    base = box.value ? box.value.replace(/\s*$/, ' ') : '';
    rec.onresult = (e) => {
      let finalText = '', interim = '';
      for (let i = 0; i < e.results.length; i++) {
        (e.results[i].isFinal ? (finalText += e.results[i][0].transcript + ' ') : (interim += e.results[i][0].transcript));
      }
      box.value = base + finalText + interim;
    };
    rec.onerror = (e) => { if (e.error === 'not-allowed') alert('צריך לאשר לכרום גישה למיקרופון (בסמל המנעול ליד הכתובת).'); };
    rec.onend = () => { rec = null; setUi(false); box.value = box.value.trim(); box.focus(); };
    rec.start(); setUi(true);
  });
  // stop when the dialog closes
  document.getElementById('askDlg')?.addEventListener('close', stop);
}
