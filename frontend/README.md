# sv

Everything you need to build a Svelte project, powered by [`sv`](https://github.com/sveltejs/cli).

## Creating a project

If you're seeing this, you've probably already done this step. Congrats!

```sh
# create a new project
npx sv create my-app
```

To recreate this project with the same configuration:

```sh
# recreate this project
npx sv@0.15.1 create --template minimal --types ts --no-install frontend
```

## Developing

Once you've created a project and installed dependencies with `npm install` (or `pnpm install` or `yarn`), start a development server:

```sh
npm run dev

# or start the server and open the app in a new browser tab
npm run dev -- --open
```

## Building

To create a production version of your app:

```sh
npm run build
```

You can preview the production build with `npm run preview`.

> To deploy your app, you may need to install an [adapter](https://svelte.dev/docs/kit/adapters) for your target environment.

## Автоматическая проверка развёртывания VoidDrop

Из каталога `frontend` установите Chromium для Playwright один раз и запустите проверку.

```sh
npx playwright install chromium
npm run test:smoke
```

По умолчанию тест открывает `https://voiddrop.ru` и проверяет HTTPS, доступ к API,
прямую передачу между двумя браузерными сессиями, запись 32 МиБ в файл при
перезапуске ICE, ZIP с выбранными файлами и восстановление WebSocket. Он также
проверяет очистку частичного файла после закрытия DataChannel и скачивание
тестового контейнера по HTTP Range. Содержимое сверяется по SHA‑256.
В выводе есть время передачи одиночных файлов. Время зависит от машины и сети запуска.

Для проверки TURN на сервере с работающим Coturn включите дополнительные сценарии.

```powershell
$env:VOIDDROP_SMOKE_TURN = '1'
try {
    npm run test:smoke
} finally {
    Remove-Item Env:VOIDDROP_SMOKE_TURN
}
```

Два дополнительных сценария принудительно используют TURN по UDP и TCP. Каждый
проверяет выбранный маршрут по статистике WebRTC и сверяет SHA‑256 полученного
файла. Браузеры получают TURN-учётки автоматически через сессию передачи.

`VOIDDROP_SMOKE_URL` задаёт адрес другого стенда. `VOIDDROP_SMOKE_API_URL` включает
проверку закрытых API-эндпоинтов на этом стенде. `VOIDDROP_SMOKE_CHANNEL=chrome`
позволяет запустить установленный Chrome вместо Chromium Playwright.

Для проверки HTTP-скачивания задай один тестовый каталог в
`OFFLINE_DOWNLOAD_DIR` у backend и в `VOIDDROP_SMOKE_OFFLINE_DIR` у
Playwright. Тест создаёт зашифрованный контейнер и удаляет его после
проверки двух ответов HTTP 206 и контрольной суммы файла. Для локального
запуска с Axum без Caddy оставь `VOIDDROP_SMOKE_API_URL` пустой.
