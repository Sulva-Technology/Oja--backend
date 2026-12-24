const { execSync } = require('child_process');

module.exports = async () => {
  require('./env');
  execSync('npx prisma migrate deploy', { stdio: 'pipe', env: process.env });
};
