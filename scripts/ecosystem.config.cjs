const { join } = require('node:path');

module.exports = {
  apps: [
    {
      name: 'backend',
      cwd: join(__dirname, 'backend'),
      script: 'dist/main.js',
    },
    {
      name: 'frontend',
      cwd: join(__dirname, 'web', 'frontend'),
      script: 'server.js',
      env: {
        HOSTNAME: '0.0.0.0',
        PORT: '3000',
      },
    },
  ],
};
