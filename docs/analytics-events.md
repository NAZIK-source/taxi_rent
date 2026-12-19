# Google Analytics 4 — TaxiRent Web

Поток: TaxiRent Web, Measurement ID `G-CHHDME8CWG`, Stream ID `16586807242`. Код: `site/assets/js/analytics.js` (подключается через `initChrome`). Яндекс.Метрика исключена решением CEO (20.12.2026).

## Правила
- Скрипт Google загружается и события отправляются **только после согласия** (баннер при первом визите). Отказ и изменение решения: «Настройки аналитики» в подвале и кнопки в `/privacy/#analytics`. Отзыв удаляет cookie `_ga*`, ставит `ga-disable`.
- Сбор только на `taxirent.kz`; не собираются автотесты (`navigator.webdriver`), localhost/dev, отладочная сборка Android, «Не отслеживать» и GPC.
- Адрес и referrer задаются через `gtag('set', {page_location, page_referrer: ''})` ДО `config`: так они действуют на все события, включая автоматические (page_view, view_search_results). Параметр только в `config` на автособытия НЕ действовал: в Google уходил полный URL с query (проверено реальным gtag.js, см. отчёт).
- Режим согласия: `ad_storage`, `ad_user_data`, `ad_personalization` = denied; `allow_google_signals` и персонализация рекламы выключены; `ads_data_redaction` включён. `send_page_view:false` — page_view шлётся вручную один раз за загрузку.
- Адрес страницы в событиях — без параметров, кроме `?id=` карточки. Referrer не передаётся. Параметры событий — белый список; значения с e-mail, ссылками, длинными числами отбрасываются.

## События
| Событие | Когда | Параметры |
| --- | --- | --- |
| `page_view` | загрузка страницы (после согласия); отправляется самим gtag при `config` — отдельного `event('page_view')` в коде нет, иначе будет дубль | page_location, page_title |
| `sign_up` | регистрация завершена (контактный телефон сохранён) | method=site |
| `login` | вход выполнен | method=telegram / email |
| `view_item` | открыта карточка активного объявления (один раз на страницу) | item_id, item_name |
| `search` | выдача каталога с фильтрами (дедупликация одинаковых) | search_term (марка/модель), city |
| `contact_click` | нажата кнопка связи | method=call / whatsapp / telegram, item_id |
| `listing_created` | объявление создано (HTTP 201, не правка и не повтор) | item_id |
| `generate_lead` | **не реализовано**: формы заявки на аренду в продукте нет; в белом списке зарезервировано |  |

## Действия CEO в интерфейсе GA4 (в коде это настроить нельзя)
1. Admin → Data streams → TaxiRent Web → Enhanced measurement: **выключить** Outbound clicks, Site search, Form interactions, Page changes based on browser history events (иначе GA добавит свои события со ссылками и адресами с параметрами и продублирует page_view). Остальные автособытия (scroll, file downloads, video) выключить за ненадобностью.
2. Data retention → 14 months (как указано в политике).
3. Google signals и Ads linking — не включать. Internal traffic / developer traffic: при необходимости фильтры по IP команды.
4. Key events: `sign_up`, `contact_click`, `listing_created`.
5. Data collection → отключить сбор через Google Signals; проверить, что нет связанных рекламных аккаунтов.

## Проверка
`test/browser/ga_e2e.ts` (23 проверки, заглушка вместо Google), `test/seo.test.ts` S6. CSP в nginx/HTML не используется; если появится — разрешить `script-src https://www.googletagmanager.com`, `connect-src https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com`.
