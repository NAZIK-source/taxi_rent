// Импортируется первым: фиксирует токен админа для тестов независимо от .env.
process.env.ADMIN_TOKEN = 'test-admin-token';
process.env.CHANNEL_ID = ''; // тесты не должны писать в Telegram
