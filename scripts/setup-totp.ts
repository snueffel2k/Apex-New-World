import { buildOtpAuthUri, generateTotpSecret } from '../src/server/execution/ownerPinAuth.ts';

const secret = generateTotpSecret(20);
const uri = buildOtpAuthUri({
  secret,
  issuer: 'Apex v7 Pure Quant',
  accountName: 'owner',
});

console.log('');
console.log('=== Apex v7.0 — Google Authenticator (TOTP 2FA) Setup ===');
console.log('');
console.log('1) In deiner .env auf dem VPS eintragen:');
console.log(`OWNER_TOTP_SECRET="${secret}"`);
console.log('');
console.log('2) In Google Authenticator -> "+" -> "Setup-Schluessel eingeben":');
console.log('   Kontoname: Apex v7 Pure Quant');
console.log(`   Schluessel: ${secret}`);
console.log('   Typ:        Zeitbasiert (Time-based, 6 Stellen, 30s)');
console.log('');
console.log('   Alternativ (otpauth URI):');
console.log(`   ${uri}`);
console.log('');
console.log('3) Danach Container neu starten:');
console.log('   docker compose up -d');
console.log('');
