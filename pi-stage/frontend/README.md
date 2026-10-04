# Stage frontend

Angular 19 sources for the standalone Stage SDK host.

```sh
npm ci --prefix pi-stage/frontend
npm run build --prefix pi-stage/frontend
npm run stage
```

The build script emits a self-contained `../web/index.html` with embedded JavaScript,
CSS and Hack fonts. It removes duplicate generated assets and retains third-party
license notices. Commit these release files alongside source changes.

End-to-end checks live in `../test/browser.test.mjs` and use a disposable headless
Chrome profile. See `../README.md` for commands and environment variables.
