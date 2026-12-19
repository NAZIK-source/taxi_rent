// После удаления из кабинета (?done=1) показываем подтверждение.
if (new URLSearchParams(location.search).get('done') === '1') { const el = document.getElementById('del-done'); if (el) el.hidden = false; }
