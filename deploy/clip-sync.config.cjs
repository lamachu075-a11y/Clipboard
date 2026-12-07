// The sync service, under pm2.
//
//   pm2 start deploy/clip-sync.config.cjs && pm2 save
//
// This is the file pm2 actually runs - the live copy IS this one, not a copy
// of it somewhere else, so there is nothing to keep in step.
//
// The paths come from this file's own location rather than being written out,
// so a checkout anywhere works. The one thing deliberately NOT derived is the
// database: it lives outside the checkout, because a library of saved projects
// should not be something a rebuild deletes or a `git clean` takes with it.
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const HOME = process.env.HOME || '/root';

module.exports = {
  apps: [
    {
      name: 'clip-sync',
      script: path.join(ROOT, 'server', 'sync.js'),
      cwd: ROOT,
      env: {
        CLIP_SYNC_PORT: process.env.CLIP_SYNC_PORT || '8788',
        // Loopback only. The web server in front of it is what the internet
        // reaches; this is not something to expose directly.
        CLIP_SYNC_HOST: process.env.CLIP_SYNC_HOST || '127.0.0.1',
        CLIP_SYNC_DATA: process.env.CLIP_SYNC_DATA || '/var/lib/clip-sync',
      },
      autorestart: true,
      restart_delay: 3000,
      // It answers a few small requests and writes rows. More than this and
      // something is wrong with the service rather than with the load.
      max_memory_restart: '200M',
      out_file: path.join(HOME, '.pm2', 'logs', 'clip-sync-out.log'),
      error_file: path.join(HOME, '.pm2', 'logs', 'clip-sync-error.log'),
      time: true,
    },
  ],
};
