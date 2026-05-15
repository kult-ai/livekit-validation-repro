/**
 * gen-audio.ts — generate WAV audio clips for the validation reproducer.
 *
 * Uses ElevenLabs streaming TTS to produce 16-bit PCM 24kHz mono WAV files.
 * Run once: pnpm exec tsx src/gen-audio.ts
 *
 * Requires ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID in .env (repo root).
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { config as dotenvConfig } from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, "..", ".env");
dotenvConfig({ path: envPath });

const AUDIO_DIR = path.join(__dirname, "..", "audio");
const OUTPUT_SAMPLE_RATE = 24000;

interface AudioClip {
  filename: string;
  text: string;
  description: string;
}

const CLIPS: AudioClip[] = [
  {
    filename: "s1-strongest-weapon.wav",
    text: "What's the strongest weapon?",
    description: "S1 phrase 1",
  },
  {
    filename: "s1-tell-me-more.wav",
    text: "Tell me more",
    description: "S1 phrase 2",
  },
  {
    filename: "s2-wait-stop.wav",
    text: "Wait, stop",
    description: "S2 barge-in clip",
  },
  {
    filename: "s3-how-do-i-get-it.wav",
    text: "How do I get it?",
    description: "S3 dependent follow-up",
  },
];

/**
 * Write a 16-bit PCM buffer as a WAV file with proper RIFF header.
 */
function writePcmAsWav(pcm: Buffer, filePath: string): void {
  const byteRate = OUTPUT_SAMPLE_RATE * 2; // 16-bit mono
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);  // PCM
  header.writeUInt16LE(1, 22);  // mono
  header.writeUInt32LE(OUTPUT_SAMPLE_RATE, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32);  // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(filePath, Buffer.concat([header, pcm]));

  const numSamples = pcm.length / 2;
  const durationS = numSamples / OUTPUT_SAMPLE_RATE;
  console.log(`  Wrote ${path.basename(filePath)} (${durationS.toFixed(2)}s, ${pcm.length} bytes PCM)`);
}

async function fetchElevenLabsPcm(
  text: string,
  apiKey: string,
  voiceId: string,
): Promise<Buffer> {
  const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream?output_format=pcm_${OUTPUT_SAMPLE_RATE}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "xi-api-key": apiKey,
    },
    body: JSON.stringify({
      text,
      model_id: "eleven_flash_v2_5",
      voice_settings: { stability: 0.50, similarity_boost: 0.85, speed: 1.0 },
    }),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => "(unreadable)");
    throw new Error(`ElevenLabs error ${resp.status}: ${body}`);
  }

  const chunks: Uint8Array[] = [];
  const reader = resp.body!.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

async function main(): Promise<void> {
  const apiKey = process.env["ELEVENLABS_API_KEY"];
  if (!apiKey) {
    console.error("ELEVENLABS_API_KEY not set — cannot generate audio clips");
    process.exit(1);
  }
  const voiceId = process.env["ELEVENLABS_VOICE_ID"] ?? "hpp4J3VqNfWAUOO0d1Us";

  if (!fs.existsSync(AUDIO_DIR)) {
    fs.mkdirSync(AUDIO_DIR, { recursive: true });
  }

  console.log(`Generating audio clips via ElevenLabs (voice=${voiceId})...`);

  for (const clip of CLIPS) {
    const outPath = path.join(AUDIO_DIR, clip.filename);
    if (fs.existsSync(outPath)) {
      console.log(`  Skipping ${clip.filename} (already exists)`);
      continue;
    }

    console.log(`  Generating ${clip.description}: "${clip.text}"`);
    const pcm = await fetchElevenLabsPcm(clip.text, apiKey, voiceId);
    writePcmAsWav(pcm, outPath);
  }

  console.log("Done. Audio clips written to audio/");
}

main().catch((err) => {
  console.error("gen-audio failed:", err);
  process.exit(1);
});
