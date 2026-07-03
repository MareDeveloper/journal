import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // Standard for GCM
const KEY_STRING = process.env.ENCRYPTION_KEY_KEY;

if (!KEY_STRING) {
  throw new Error('ENCRYPTION_KEY is missing in the .env file');
}

// Support both 32-character plain strings and 64-character hex strings (32 bytes)
let KEY: Buffer;
if (KEY_STRING.length === 64 && /^[0-9a-fA-F]+$/.test(KEY_STRING)) {
  KEY = Buffer.from(KEY_STRING, 'hex');
} else if (KEY_STRING.length === 32) {
  KEY = Buffer.from(KEY_STRING, 'utf8');
} else {
  throw new Error('ENCRYPTION_KEY must be either a 32-character string or a 64-character hex string');
}

/**
 * Encrypts text using AES-256-GCM
 * Returns a string in the format: iv:authTag:ciphertext (all base64)
 */
export function encrypt(text: string): string {
  if (!text) return text;
  
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, KEY, iv);
  
  let encrypted = cipher.update(text, 'utf8', 'base64');
  encrypted += cipher.final('base64');
  
  const authTag = cipher.getAuthTag().toString('base64');
  
  return `${iv.toString('base64')}:${authTag}:${encrypted}`;
}

/**
 * Decrypts text using AES-256-GCM
 * Expects a string in the format: iv:authTag:ciphertext
 */
export function decrypt(text: string): string {
  if (!text || !text.includes(':')) return text;
  
  try {
    const [ivBase64, authTagBase64, ciphertextBase64] = text.split(':');
    
    const iv = Buffer.from(ivBase64, 'base64');
    const authTag = Buffer.from(authTagBase64, 'base64');
    const decipher = crypto.createDecipheriv(ALGORITHM, KEY, iv);
    
    decipher.setAuthTag(authTag);
    
    let decrypted = decipher.update(ciphertextBase64, 'base64', 'utf8');
    decrypted += decipher.final('utf8');
    
    return decrypted;
  } catch (error) {
    console.error('Decryption failed:', error.message);
    return text; // Return original if decryption fails (e.g., if it wasn't encrypted)
  }
}
