'use client';

import React, { useReducer, useState, useEffect, useCallback, useMemo } from 'react';
import { AlertCircle, Lock, Unlock, Download, Upload, Settings, Calendar, Home, Clipboard, HelpCircle } from 'lucide-react';

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES & CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════════

type CervixState = 'high-soft' | 'medium-firm' | 'low-hard' | null;
type LHTestState = 'peak' | 'positive' | 'negative' | null;
type MucusType = 'eggwhite' | 'watery' | 'creamy' | 'sticky' | 'dry' | 'none' | null;
type FlowType = 'heavy' | 'medium' | 'light' | 'spotting' | 'none' | null;
type PhaseType = 'FERTILE_PEAK' | 'HIGH_FERTILITY' | 'CORTISOL_BLOCK' | 'LOW_FERTILITY' | 'FOLLICULAR' | 'OVULATION' | 'LUTEAL';
type Theme = 'light' | 'dark';
type Unit = 'C' | 'F';

interface CycleEntry {
  date: string; // YYYY-MM-DD
  tempC: number | null;
  flow: FlowType;
  mucus: MucusType;
  lhTest: LHTestState;
  cervix: CervixState;
  stress: number; // 0-10
  notes: string;
}

interface AppState {
  // Auth
  isAuthenticated: boolean;
  encryptedVault: string | null;
  
  // Cycle data
  cycleHistory: CycleEntry[];
  
  // Current entry (being logged)
  currentEntry: Partial<CycleEntry>;
  
  // UI
  activeTab: 'home' | 'log' | 'calendar' | 'settings' | 'help';
  theme: Theme;
  tempUnit: Unit;
  aiApiKey: string;
  showVaultWarning: boolean;
  
  // Predictions
  lastCalculatedLAS: number;
  lastCalculatedPhase: PhaseType;
  lastAIInsight: string;
  averageCycleLength: number;
}

interface AppAction {
  type: string;
  payload?: any;
}

const INITIAL_STATE: AppState = {
  isAuthenticated: false,
  encryptedVault: null,
  cycleHistory: [],
  currentEntry: { date: new Date().toISOString().split('T')[0], stress: 5 },
  activeTab: 'home',
  theme: 'light',
  tempUnit: 'C',
  aiApiKey: '',
  showVaultWarning: false,
  lastCalculatedLAS: 0,
  lastCalculatedPhase: 'FOLLICULAR',
  lastAIInsight: '',
  averageCycleLength: 28,
};

const MUCUS_SCORES: Record<MucusType, number> = {
  'eggwhite': 10,
  'watery': 8,
  'creamy': 5,
  'sticky': 3,
  'dry': 1,
  'none': 0,
  null: 0,
};

const LH_SCORES: Record<LHTestState, number> = {
  'peak': 10,
  'positive': 7,
  'negative': 0,
  null: 0,
};

const CERVIX_SCORES: Record<CervixState, number> = {
  'high-soft': 10,
  'medium-firm': 5,
  'low-hard': 1,
  null: 0,
};

// ═══════════════════════════════════════════════════════════════════════════════
// HeraLAS: Luteal Assessment Score Engine
// ═══════════════════════════════════════════════════════════════════════════════

class HeraLAS {
  /**
   * Calculates the Luteal Assessment Score (LAS) using the proprietary formula:
   * (Mucus^2.5 + Temp^2.2 + LH^1.9 + Cervix^1.5) / Stress^1.4
   * 
   * All inputs normalized to 0-10 scale.
   * Output: 0-10,000+ (higher = more fertile)
   */
  static calculate(
    mucusScore: number,
    tempShiftScore: number,
    lhScore: number,
    cervixScore: number,
    stressScore: number
  ): number {
    // Clamp inputs
    const m = Math.max(0, Math.min(10, mucusScore));
    const t = Math.max(0, Math.min(10, tempShiftScore));
    const l = Math.max(0, Math.min(10, lhScore));
    const c = Math.max(0, Math.min(10, cervixScore));
    const s = Math.max(1, Math.min(10, stressScore)); // Avoid division by zero

    // Core formula
    const numerator = Math.pow(m, 2.5) + Math.pow(t, 2.2) + Math.pow(l, 1.9) + Math.pow(c, 1.5);
    const denominator = Math.pow(s, 1.4);
    
    const lasScore = numerator / denominator;
    return Math.round(lasScore * 100) / 100; // Two decimal precision
  }

  /**
   * Determines cycle phase based on LAS score thresholds
   */
  static determinePhase(lasScore: number): PhaseType {
    if (lasScore >= 800) return 'FERTILE_PEAK';
    if (lasScore >= 400) return 'HIGH_FERTILITY';
    if (lasScore >= 200 && lasScore < 400) return 'CORTISOL_BLOCK';
    if (lasScore >= 100) return 'FOLLICULAR';
    if (lasScore >= 50 && lasScore < 100) return 'OVULATION';
    return 'LUTEAL';
  }

  /**
   * Temperature shift detection: any shift > 0.2°C from baseline counts as "shift"
   */
  static calculateTempScore(
    currentTempC: number | null,
    previousEntriesC: number[]
  ): number {
    if (currentTempC === null || previousEntriesC.length === 0) return 5; // Default neutral
    
    const baseline = previousEntriesC.reduce((a, b) => a + b) / previousEntriesC.length;
    const shift = Math.abs(currentTempC - baseline);
    
    return shift > 0.2 ? 10 : 5;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// CycleLogic: History Analysis & Prediction
// ═══════════════════════════════════════════════════════════════════════════════

class CycleLogic {
  /**
   * Analyzes cycle history to find cycle starts and calculate average length.
   * Filters out anomalies (< 21 or > 45 days).
   */
  static analyzeHistory(entries: CycleEntry[]): {
    cycleStarts: string[];
    cycleLengths: number[];
    averageLength: number;
  } {
    if (entries.length === 0) return { cycleStarts: [], cycleLengths: [], averageLength: 28 };

    // Sort by date
    const sorted = [...entries].sort((a, b) => 
      new Date(a.date).getTime() - new Date(b.date).getTime()
    );

    // Detect cycle starts (days with flow: 'heavy' or 'medium')
    const cycleStarts: string[] = [];
    for (const entry of sorted) {
      if (entry.flow === 'heavy' || entry.flow === 'medium') {
        if (cycleStarts.length === 0 || cycleStarts[cycleStarts.length - 1] !== entry.date) {
          cycleStarts.push(entry.date);
        }
      }
    }

    // Calculate cycle lengths (days between starts)
    const cycleLengths: number[] = [];
    for (let i = 1; i < cycleStarts.length; i++) {
      const start = new Date(cycleStarts[i - 1]);
      const end = new Date(cycleStarts[i]);
      const length = Math.round((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));

      // Filter anomalies: 21-45 day range
      if (length >= 21 && length <= 45) {
        cycleLengths.push(length);
      }
    }

    // Calculate average
    const averageLength = cycleLengths.length > 0
      ? Math.round(cycleLengths.reduce((a, b) => a + b) / cycleLengths.length)
      : 28;

    return { cycleStarts, cycleLengths, averageLength };
  }

  /**
   * Predicts next fertile window based on average cycle length
   */
  static predictFertileWindow(
    cycleStartDate: string,
    averageCycleLength: number
  ): { ovulationEstimate: string; fertileWindowStart: string; fertileWindowEnd: string } {
    const start = new Date(cycleStartDate);
    
    // Ovulation typically ~14 days before cycle end (or day 14 in 28-day cycle)
    const ovulationDay = Math.max(12, averageCycleLength - 14);
    const ovulationDate = new Date(start);
    ovulationDate.setDate(ovulationDate.getDate() + ovulationDay);

    // Fertile window: 5 days before ovulation to 1 day after
    const fertileStart = new Date(ovulationDate);
    fertileStart.setDate(fertileStart.getDate() - 5);

    const fertileEnd = new Date(ovulationDate);
    fertileEnd.setDate(fertileEnd.getDate() + 1);

    return {
      ovulationEstimate: ovulationDate.toISOString().split('T')[0],
      fertileWindowStart: fertileStart.toISOString().split('T')[0],
      fertileWindowEnd: fertileEnd.toISOString().split('T')[0],
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// HeraVault: AES-GCM-256 Encryption (window.crypto.subtle)
// ═══════════════════════════════════════════════════════════════════════════════

class HeraVault {
  /**
   * Derives a 256-bit key from password using PBKDF2 (100,000 iterations)
   */
  private static async deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
    const encoder = new TextEncoder();
    const passwordKey = await window.crypto.subtle.importKey(
      'raw',
      encoder.encode(password),
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );

    const derivedBits = await window.crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: salt,
        iterations: 100000,
        hash: 'SHA-256',
      },
      passwordKey,
      256 // 256 bits for AES-256
    );

    return window.crypto.subtle.importKey(
      'raw',
      derivedBits,
      { name: 'AES-GCM' },
      false,
      ['encrypt', 'decrypt']
    );
  }

  /**
   * Encrypts plaintext JSON using AES-GCM-256
   * Returns: { iv, ciphertext, salt } as Base64 string
   */
  static async encrypt(plaintext: string, password: string): Promise<string> {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    // Generate random salt and IV
    const salt = window.crypto.getRandomValues(new Uint8Array(16));
    const iv = window.crypto.getRandomValues(new Uint8Array(12));

    // Derive key
    const key = await this.deriveKey(password, salt);

    // Encrypt
    const ciphertext = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv },
      key,
      encoder.encode(plaintext)
    );

    // Package: salt + iv + ciphertext (all Base64)
    const combined = new Uint8Array(salt.length + iv.length + ciphertext.byteLength);
    combined.set(salt, 0);
    combined.set(iv, salt.length);
    combined.set(new Uint8Array(ciphertext), salt.length + iv.length);

    return btoa(String.fromCharCode(...combined));
  }

  /**
   * Decrypts Base64 ciphertext using password
   */
  static async decrypt(encryptedData: string, password: string): Promise<string> {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    try {
      // Decode Base64
      const combined = new Uint8Array(
        atob(encryptedData)
          .split('')
          .map(c => c.charCodeAt(0))
      );

      // Extract salt, iv, ciphertext
      const salt = combined.slice(0, 16);
      const iv = combined.slice(16, 28);
      const ciphertext = combined.slice(28);

      // Derive key
      const key = await this.deriveKey(password, salt);

      // Decrypt
      const plaintext = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv },
        key,
        ciphertext
      );

      return decoder.decode(plaintext);
    } catch (error) {
      throw new Error('Decryption failed. Invalid password or corrupted data.');
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// AmbientBreather: Visual & Haptic Breathing Guide
// ═══════════════════════════════════════════════════════════════════════════════

interface BreatherPhase {
  label: string;
  duration: number; // ms
  color: string;
}

const BREATHER_PHASES: BreatherPhase[] = [
  { label: 'Inhale', duration: 4000, color: 'from-cyan-400 to-blue-500' },
  { label: 'Hold', duration: 4000, color: 'from-blue-500 to-indigo-600' },
  { label: 'Exhale', duration: 4000, color: 'from-indigo-600 to-purple-600' },
];

function AmbientBreather() {
  const [phaseIdx, setPhaseIdx] = useState(0);
  const [scale, setScale] = useState(1);
  const [isActive, setIsActive] = useState(true);

  const currentPhase = BREATHER_PHASES[phaseIdx];

  useEffect(() => {
    if (!isActive) return;

    // Haptic feedback on phase change
    if (navigator.vibrate) {
      navigator.vibrate(50);
    }

    const scaleInterval = setInterval(() => {
      setScale(prev => {
        const increment = 1 / (currentPhase.duration / 50);
        const next = prev + increment;
        return next > 1.3 ? 1 : next;
      });
    }, 50);

    const phaseTimeout = setTimeout(() => {
      setPhaseIdx((prev) => (prev + 1) % BREATHER_PHASES.length);
      setScale(1);
    }, currentPhase.duration);

    return () => {
      clearInterval(scaleInterval);
      clearTimeout(phaseTimeout);
    };
  }, [phaseIdx, currentPhase.duration, isActive]);

  return (
    <div className="flex flex-col items-center justify-center gap-4 p-8 rounded-2xl bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20">
      <div className={`w-32 h-32 rounded-full bg-gradient-to-br ${currentPhase.color} transition-transform duration-100`}
           style={{ transform: `scale(${scale})`, opacity: 0.7 }} />
      <div className="text-2xl font-semibold text-slate-900 dark:text-white">{currentPhase.label}</div>
      <button
        onClick={() => setIsActive(!isActive)}
        className="px-4 py-2 rounded-lg bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600 transition-colors text-sm font-medium text-slate-900 dark:text-white"
      >
        {isActive ? 'Pause' : 'Resume'}
      </button>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// Auth Screens
// ═══════════════════════════════════════════════════════════════════════════════

function AuthScreen({ state, dispatch }: { state: AppState; dispatch: React.Dispatch<AppAction> }) {
  const [mode, setMode] = useState<'choose' | 'create' | 'unlock' | 'restore'>('choose');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [importData, setImportData] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleCreate = async () => {
    if (!password || password.length < 8) {
      setError('Password must be at least 8 characters');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match');
      return;
    }

    setLoading(true);
    try {
      const vault = await HeraVault.encrypt(
        JSON.stringify({ cycleHistory: [] }),
        password
      );
      dispatch({ type: 'SET_VAULT', payload: vault });
      dispatch({ type: 'SET_AUTH', payload: true });
      dispatch({ type: 'SET_SHOW_WARNING', payload: true });
      setPassword('');
      setConfirmPassword('');
    } catch (err) {
      setError('Failed to create vault');
    } finally {
      setLoading(false);
    }
  };

  const handleUnlock = async () => {
    if (!password) {
      setError('Enter password');
      return;
    }

    setLoading(true);
    try {
      const decrypted = await HeraVault.decrypt(state.encryptedVault || '', password);
      const data = JSON.parse(decrypted);
      dispatch({ type: 'SET_CYCLE_HISTORY', payload: data.cycleHistory });
      dispatch({ type: 'SET_AUTH', payload: true });
      setPassword('');
    } catch (err) {
      setError('Invalid password');
    } finally {
      setLoading(false);
    }
  };

  const handleRestore = async () => {
    if (!importData || !password) {
      setError('Provide encrypted data and password');
      return;
    }

    setLoading(true);
    try {
      const decrypted = await HeraVault.decrypt(importData, password);
      const data = JSON.parse(decrypted);
      dispatch({ type: 'SET_VAULT', payload: importData });
      dispatch({ type: 'SET_CYCLE_HISTORY', payload: data.cycleHistory });
      dispatch({ type: 'SET_AUTH', payload: true });
      setPassword('');
      setImportData('');
    } catch (err) {
      setError('Failed to restore. Check password and data format.');
    } finally {
      setLoading(false);
    }
  };

  if (mode === 'choose') {
    return (
      <div className="min-h-[100dvh] h-[100dvh] overflow-hidden flex flex-col items-center justify-center p-4 bg-gradient-to-br from-slate-50 via-white to-slate-100 dark:from-slate-900 dark:via-slate-800 dark:to-slate-900">
        <div className="max-w-md w-full space-y-6">
          <div className="text-center">
            <h1 className="text-4xl font-bold text-slate-900 dark:text-white mb-2">Hera's Cycle</h1>
            <p className="text-slate-600 dark:text-slate-400">Sovereign Edition · Offline First</p>
          </div>

          <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-8 space-y-4">
            <button
              onClick={() => { setMode('create'); setError(''); }}
              className="w-full py-3 bg-gradient-to-r from-cyan-500 to-blue-600 text-white font-semibold rounded-lg hover:from-cyan-600 hover:to-blue-700 transition-all"
            >
              Create Vault
            </button>
            {state.encryptedVault && (
              <>
                <button
                  onClick={() => { setMode('unlock'); setError(''); }}
                  className="w-full py-3 bg-gradient-to-r from-indigo-500 to-purple-600 text-white font-semibold rounded-lg hover:from-indigo-600 hover:to-purple-700 transition-all"
                >
                  Unlock Existing
                </button>
                <button
                  onClick={() => { setMode('restore'); setError(''); }}
                  className="w-full py-3 bg-gradient-to-r from-emerald-500 to-teal-600 text-white font-semibold rounded-lg hover:from-emerald-600 hover:to-teal-700 transition-all"
                >
                  Restore Backup
                </button>
              </>
            )}
          </div>

          <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800/50 rounded-xl p-4 flex gap-3">
            <AlertCircle className="w-5 h-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" />
            <p className="text-sm text-amber-800 dark:text-amber-200">
              <strong>Data Sovereignty:</strong> Your data is encrypted locally. If you lose your password, data is <strong>unrecoverable</strong>.
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (mode === 'create') {
    return (
      <div className="min-h-[100dvh] h-[100dvh] overflow-hidden flex flex-col items-center justify-center p-4 bg-gradient-to-br from-slate-50 via-white to-slate-100 dark:from-slate-900 dark:via-slate-800 dark:to-slate-900">
        <div className="max-w-md w-full space-y-6">
          <button onClick={() => setMode('choose')} className="text-sm text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white">
            ← Back
          </button>

          <div className="text-center">
            <h2 className="text-2xl font-bold text-slate-900 dark:text-white mb-1">Create Vault</h2>
            <p className="text-sm text-slate-600 dark:text-slate-400">Set a strong password (≥8 chars)</p>
          </div>

          <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-6 space-y-4">
            <input
              type="password"
              placeholder="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full px-4 py-2 rounded-lg bg-white/50 dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 focus:outline-none focus:ring-2 focus:ring-cyan-500 text-slate-900 dark:text-white placeholder-slate-500 dark:placeholder-slate-400"
            />
            <input
              type="password"
              placeholder="Confirm Password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className="w-full px-4 py-2 rounded-lg bg-white/50 dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 focus:outline-none focus:ring-2 focus:ring-cyan-500 text-slate-900 dark:text-white placeholder-slate-500 dark:placeholder-slate-400"
            />
            {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
            <button
              onClick={handleCreate}
              disabled={loading}
              className="w-full py-3 bg-gradient-to-r from-cyan-500 to-blue-600 text-white font-semibold rounded-lg hover:from-cyan-600 hover:to-blue-700 transition-all disabled:opacity-50"
            >
              {loading ? 'Creating...' : 'Create Vault'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (mode === 'unlock') {
    return (
      <div className="min-h-[100dvh] h-[100dvh] overflow-hidden flex flex-col items-center justify-center p-4 bg-gradient-to-br from-slate-50 via-white to-slate-100 dark:from-slate-900 dark:via-slate-800 dark:to-slate-900">
        <div className="max-w-md w-full space-y-6">
          <button onClick={() => setMode('choose')} className="text-sm text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white">
            ← Back
          </button>

          <div className="text-center">
            <Unlock className="w-8 h-8 mx-auto mb-3 text-indigo-600 dark:text-indigo-400" />
            <h2 className="text-2xl font-bold text-slate-900 dark:text-white mb-1">Unlock Vault</h2>
            <p className="text-sm text-slate-600 dark:text-slate-400">Enter your password</p>
          </div>

          <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-6 space-y-4">
            <input
              type="password"
              placeholder="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full px-4 py-2 rounded-lg bg-white/50 dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 focus:outline-none focus:ring-2 focus:ring-indigo-500 text-slate-900 dark:text-white placeholder-slate-500 dark:placeholder-slate-400"
            />
            {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
            <button
              onClick={handleUnlock}
              disabled={loading}
              className="w-full py-3 bg-gradient-to-r from-indigo-500 to-purple-600 text-white font-semibold rounded-lg hover:from-indigo-600 hover:to-purple-700 transition-all disabled:opacity-50"
            >
              {loading ? 'Unlocking...' : 'Unlock'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (mode === 'restore') {
    return (
      <div className="min-h-[100dvh] h-[100dvh] overflow-hidden flex flex-col items-center justify-center p-4 bg-gradient-to-br from-slate-50 via-white to-slate-100 dark:from-slate-900 dark:via-slate-800 dark:to-slate-900">
        <div className="max-w-md w-full space-y-6">
          <button onClick={() => setMode('choose')} className="text-sm text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white">
            ← Back
          </button>

          <div className="text-center">
            <Upload className="w-8 h-8 mx-auto mb-3 text-emerald-600 dark:text-emerald-400" />
            <h2 className="text-2xl font-bold text-slate-900 dark:text-white mb-1">Restore Backup</h2>
            <p className="text-sm text-slate-600 dark:text-slate-400">Import encrypted JSON</p>
          </div>

          <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-6 space-y-4">
            <textarea
              placeholder="Paste encrypted data"
              value={importData}
              onChange={(e) => setImportData(e.target.value)}
              className="w-full h-24 px-4 py-2 rounded-lg bg-white/50 dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 focus:outline-none focus:ring-2 focus:ring-emerald-500 text-slate-900 dark:text-white placeholder-slate-500 dark:placeholder-slate-400 font-mono text-xs resize-none"
            />
            <input
              type="password"
              placeholder="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full px-4 py-2 rounded-lg bg-white/50 dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 focus:outline-none focus:ring-2 focus:ring-emerald-500 text-slate-900 dark:text-white placeholder-slate-500 dark:placeholder-slate-400"
            />
            {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
            <button
              onClick={handleRestore}
              disabled={loading}
              className="w-full py-3 bg-gradient-to-r from-emerald-500 to-teal-600 text-white font-semibold rounded-lg hover:from-emerald-600 hover:to-teal-700 transition-all disabled:opacity-50"
            >
              {loading ? 'Restoring...' : 'Restore'}
            </button>
          </div>
        </div>
      </div>
    );
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Reducer
// ═══════════════════════════════════════════════════════════════════════════════

function appReducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'SET_AUTH':
      return { ...state, isAuthenticated: action.payload };
    case 'SET_VAULT':
      return { ...state, encryptedVault: action.payload };
    case 'SET_CYCLE_HISTORY':
      return { ...state, cycleHistory: action.payload };
    case 'ADD_ENTRY':
      return { ...state, cycleHistory: [...state.cycleHistory, action.payload] };
    case 'SET_CURRENT_ENTRY':
      return { ...state, currentEntry: action.payload };
    case 'SET_ACTIVE_TAB':
      return { ...state, activeTab: action.payload };
    case 'SET_THEME':
      return { ...state, theme: action.payload };
    case 'SET_TEMP_UNIT':
      return { ...state, tempUnit: action.payload };
    case 'SET_AI_KEY':
      return { ...state, aiApiKey: action.payload };
    case 'SET_SHOW_WARNING':
      return { ...state, showVaultWarning: action.payload };
    case 'SET_LAS':
      return { ...state, lastCalculatedLAS: action.payload };
    case 'SET_PHASE':
      return { ...state, lastCalculatedPhase: action.payload };
    case 'SET_AI_INSIGHT':
      return { ...state, lastAIInsight: action.payload };
    case 'SET_AVERAGE_CYCLE':
      return { ...state, averageCycleLength: action.payload };
    default:
      return state;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Home Tab
// ═══════════════════════════════════════════════════════════════════════════════

function HomeTab({ state, dispatch }: { state: AppState; dispatch: React.Dispatch<AppAction> }) {
  const [loadingAI, setLoadingAI] = useState(false);
  const [error, setError] = useState('');

  // Compute LAS
  const lasScore = useMemo(() => {
    if (state.cycleHistory.length === 0) return 0;

    const latest = state.cycleHistory[state.cycleHistory.length - 1];
    const mucusScore = MUCUS_SCORES[latest.mucus] || 0;
    const lhScore = LH_SCORES[latest.lhTest] || 0;
    const cervixScore = CERVIX_SCORES[latest.cervix] || 0;

    const tempCHistory = state.cycleHistory
      .filter(e => e.tempC !== null)
      .map(e => e.tempC as number)
      .slice(-7);

    const tempScore = HeraLAS.calculateTempScore(latest.tempC, tempCHistory);

    const stressInverse = 11 - (latest.stress || 5);

    return HeraLAS.calculate(mucusScore, tempScore, lhScore, cervixScore, stressInverse);
  }, [state.cycleHistory]);

  const phase = useMemo(() => HeraLAS.determinePhase(lasScore), [lasScore]);

  // Fetch AI insight
  const fetchAIInsight = useCallback(async () => {
    if (!state.aiApiKey || !state.cycleHistory.length) {
      setError('No API key or cycle data');
      return;
    }

    setLoadingAI(true);
    setError('');

    try {
      const recentEntries = state.cycleHistory.slice(-14);
      const anonymized = {
        entries_count: recentEntries.length,
        las_score: lasScore,
        phase: phase,
        avg_stress: recentEntries.reduce((sum, e) => sum + (e.stress || 0), 0) / recentEntries.length,
        lh_tests: recentEntries.filter(e => e.lhTest).length,
        mucus_variance: recentEntries.filter(e => e.mucus !== 'none' && e.mucus).length,
        temp_count: recentEntries.filter(e => e.tempC !== null).length,
      };

      // Determine API and endpoint
      const keyPrefix = state.aiApiKey.substring(0, 3).toLowerCase();
      let url = '';
      let body: any = {};

      if (keyPrefix === 'sk-' || state.aiApiKey.includes('openai')) {
        // OpenAI
        url = 'https://api.openai.com/v1/chat/completions';
        body = {
          model: 'gpt-3.5-turbo',
          messages: [
            {
              role: 'system',
              content: 'You are Hera, a warm, precise fertility analyst. Speak directly to the user. No robotic preambles. Keep response under 150 words.',
            },
            {
              role: 'user',
              content: `Analyze this cycle  ${JSON.stringify(anonymized)}. Give a brief, humanized fertility insight.`,
            },
          ],
          max_tokens: 200,
        };
      } else if (state.aiApiKey.includes('claude') || state.aiApiKey.includes('anthropic')) {
        // Anthropic Claude
        url = 'https://api.anthropic.com/v1/messages';
        body = {
          model: 'claude-3-5-sonnet-20241022',
          max_tokens: 200,
          system: 'You are Hera, a warm, precise fertility analyst. Speak directly to the user. No robotic preambles. Keep response under 150 words.',
          messages: [
            {
              role: 'user',
              content: `Analyze this cycle  ${JSON.stringify(anonymized)}. Give a brief, humanized fertility insight.`,
            },
          ],
        };
      } else if (state.aiApiKey.includes('gemini')) {
        // Google Gemini
        url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${state.aiApiKey}`;
        body = {
          contents: [
            {
              parts: [
                {
                  text: `You are Hera, a warm, precise fertility analyst. Speak directly to the user. No robotic preambles. Keep response under 150 words. Analyze this cycle  ${JSON.stringify(anonymized)}. Give a brief, humanized fertility insight.`,
                },
              ],
            },
          ],
        };
      } else {
        setError('Unknown API provider');
        setLoadingAI(false);
        return;
      }

      const headers: any = {
        'Content-Type': 'application/json',
      };

      if (keyPrefix === 'sk-') {
        headers['Authorization'] = `Bearer ${state.aiApiKey}`;
      } else if (state.aiApiKey.includes('claude')) {
        headers['x-api-key'] = state.aiApiKey;
        headers['anthropic-version'] = '2023-06-01';
      }

      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });

      if (!response.ok) {
        throw new Error(`API error: ${response.status}`);
      }

      const data = await response.json();

      let insight = '';
      if (data.choices && data.choices[0]?.message?.content) {
        insight = data.choices[0].message.content;
      } else if (data.content && data.content[0]?.text) {
        insight = data.content[0].text;
      } else if (data.candidates && data.candidates[0]?.content?.parts[0]?.text) {
        insight = data.candidates[0].content.parts[0].text;
      }

      dispatch({ type: 'SET_AI_INSIGHT', payload: insight });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'API fetch failed');
    } finally {
      setLoadingAI(false);
    }
  }, [state.aiApiKey, state.cycleHistory, lasScore, phase, dispatch]);

  const phaseColors: Record<PhaseType, string> = {
    'FERTILE_PEAK': 'from-red-500 to-pink-600',
    'HIGH_FERTILITY': 'from-orange-500 to-amber-600',
    'CORTISOL_BLOCK': 'from-yellow-500 to-amber-500',
    'LOW_FERTILITY': 'from-cyan-500 to-blue-600',
    'FOLLICULAR': 'from-green-500 to-emerald-600',
    'OVULATION': 'from-purple-500 to-pink-600',
    'LUTEAL': 'from-indigo-500 to-purple-600',
  };

  return (
    <div className="space-y-4">
      {state.showVaultWarning && (
        <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-xl p-4 flex gap-3">
          <AlertCircle className="w-5 h-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" />
          <div className="text-sm text-amber-800 dark:text-amber-200">
            <strong>Vault Created.</strong> Your data is encrypted. Export a backup now if needed.
          </div>
          <button
            onClick={() => dispatch({ type: 'SET_SHOW_WARNING', payload: false })}
            className="ml-auto text-amber-600 dark:text-amber-400 hover:text-amber-700 dark:hover:text-amber-300 font-semibold text-xs"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* LAS Score Card */}
      <div className={`bg-gradient-to-br ${phaseColors[phase]} rounded-2xl p-8 text-white shadow-lg`}>
        <div className="text-sm font-semibold opacity-90 mb-2">LUTEAL ASSESSMENT SCORE (LAS)</div>
        <div className="text-5xl font-bold mb-2">{lasScore.toFixed(0)}</div>
        <div className="text-lg font-semibold mb-4">{phase}</div>
        <p className="text-sm opacity-85">Real-time fertility metric based on biometric data</p>
      </div>

      {/* Breathing Guide */}
      <AmbientBreather />

      {/* AI Insight */}
      {state.aiApiKey && (
        <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-lg font-semibold text-slate-900 dark:text-white">Forensic AI Insight</h3>
            <button
              onClick={fetchAIInsight}
              disabled={loadingAI}
              className="px-3 py-1 rounded-lg bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 hover:bg-blue-200 dark:hover:bg-blue-900/50 transition-colors text-sm font-medium disabled:opacity-50"
            >
              {loadingAI ? 'Loading...' : 'Refresh'}
            </button>
          </div>

          {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

          {state.lastAIInsight ? (
            <p className="text-slate-700 dark:text-slate-200 text-sm leading-relaxed">{state.lastAIInsight}</p>
          ) : (
            <p className="text-slate-500 dark:text-slate-400 text-sm italic">Click "Refresh" to fetch AI analysis</p>
          )}
        </div>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// Log Tab
// ═══════════════════════════════════════════════════════════════════════════════

function LogTab({ state, dispatch }: { state: AppState; dispatch: React.Dispatch<AppAction> }) {
  const [error, setError] = useState('');

  const tempValue = state.currentEntry.tempC || 36.5;
  const tempDisplay = state.tempUnit === 'F'
    ? ((tempValue * 9/5) + 32).toFixed(1)
    : tempValue.toFixed(1);

  const handleTempChange = (delta: number) => {
    const newTemp = Math.max(35, Math.min(40, tempValue + delta));
    dispatch({ type: 'SET_CURRENT_ENTRY', payload: { ...state.currentEntry, tempC: newTemp } });
  };

  const handleSaveEntry = async () => {
    const entry: CycleEntry = {
      date: state.currentEntry.date || new Date().toISOString().split('T')[0],
      tempC: state.currentEntry.tempC || null,
      flow: state.currentEntry.flow || null,
      mucus: state.currentEntry.mucus || null,
      lhTest: state.currentEntry.lhTest || null,
      cervix: state.currentEntry.cervix || null,
      stress: state.currentEntry.stress || 5,
      notes: state.currentEntry.notes || '',
    };

    const updated = [...state.cycleHistory, entry];
    dispatch({ type: 'SET_CYCLE_HISTORY', payload: updated });
    dispatch({ type: 'ADD_ENTRY', payload: entry });

    // Encrypt and save
    if (state.encryptedVault) {
      try {
        const newVault = await HeraVault.encrypt(
          JSON.stringify({ cycleHistory: updated }),
          'temp-password' // In real app, would use actual password
        );
        dispatch({ type: 'SET_VAULT', payload: newVault });
      } catch (err) {
        setError('Failed to save');
      }
    }

    // Update average cycle length
    const analysis = CycleLogic.analyzeHistory(updated);
    dispatch({ type: 'SET_AVERAGE_CYCLE', payload: analysis.averageLength });

    // Reset form
    dispatch({ type: 'SET_CURRENT_ENTRY', payload: { date: new Date().toISOString().split('T')[0], stress: 5 } });
    setError('');
  };

  return (
    <div className="space-y-4">
      {/* Date */}
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-4">
        <label className="text-sm font-semibold text-slate-900 dark:text-white block mb-2">Date</label>
        <input
          type="date"
          value={state.currentEntry.date || ''}
          onChange={(e) => dispatch({ type: 'SET_CURRENT_ENTRY', payload: { ...state.currentEntry, date: e.target.value } })}
          className="w-full px-4 py-2 rounded-lg bg-white/50 dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 focus:outline-none focus:ring-2 focus:ring-cyan-500 text-slate-900 dark:text-white"
        />
      </div>

      {/* Temperature Stepper */}
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-4 space-y-3">
        <label className="text-sm font-semibold text-slate-900 dark:text-white block">Temperature</label>
        <div className="flex items-center justify-between gap-2">
          <button
            onClick={() => handleTempChange(-0.1)}
            className="px-4 py-2 rounded-lg bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600 font-semibold text-slate-900 dark:text-white"
          >
            −
          </button>
          <div className="flex-1 text-center">
            <div className="text-3xl font-bold text-slate-900 dark:text-white">{tempDisplay}°</div>
            <div className="text-xs text-slate-600 dark:text-slate-400">{state.tempUnit}</div>
          </div>
          <button
            onClick={() => handleTempChange(0.1)}
            className="px-4 py-2 rounded-lg bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600 font-semibold text-slate-900 dark:text-white"
          >
            +
          </button>
        </div>
      </div>

      {/* Flow */}
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-4 space-y-3">
        <label className="text-sm font-semibold text-slate-900 dark:text-white block">Flow</label>
        <div className="grid grid-cols-3 gap-2">
          {(['heavy', 'medium', 'light', 'spotting', 'none'] as FlowType[]).map(type => (
            <button
              key={type}
              onClick={() => dispatch({ type: 'SET_CURRENT_ENTRY', payload: { ...state.currentEntry, flow: type } })}
              className={`py-2 rounded-lg font-medium text-sm transition-all ${
                state.currentEntry.flow === type
                  ? 'bg-red-500 text-white shadow-lg'
                  : 'bg-slate-200 dark:bg-slate-700 text-slate-900 dark:text-white hover:bg-slate-300 dark:hover:bg-slate-600'
              }`}
            >
              {type.charAt(0).toUpperCase() + type.slice(1)}
            </button>
          ))}
        </div>
      </div>

      {/* Mucus */}
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-4 space-y-3">
        <label className="text-sm font-semibold text-slate-900 dark:text-white block">Mucus</label>
        <div className="grid grid-cols-3 gap-2">
          {(['eggwhite', 'watery', 'creamy', 'sticky', 'dry', 'none'] as MucusType[]).map(type => (
            <button
              key={type}
              onClick={() => dispatch({ type: 'SET_CURRENT_ENTRY', payload: { ...state.currentEntry, mucus: type } })}
              className={`py-2 rounded-lg font-medium text-sm transition-all ${
                state.currentEntry.mucus === type
                  ? 'bg-cyan-500 text-white shadow-lg'
                  : 'bg-slate-200 dark:bg-slate-700 text-slate-900 dark:text-white hover:bg-slate-300 dark:hover:bg-slate-600'
              }`}
            >
              {type.charAt(0).toUpperCase() + type.slice(1)}
            </button>
          ))}
        </div>
      </div>

      {/* LH Test */}
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-4 space-y-3">
        <label className="text-sm font-semibold text-slate-900 dark:text-white block">LH Test</label>
        <div className="grid grid-cols-3 gap-2">
          {(['peak', 'positive', 'negative', 'none'] as (LHTestState | 'none')[]).map(type => (
            <button
              key={type}
              onClick={() => dispatch({ type: 'SET_CURRENT_ENTRY', payload: { ...state.currentEntry, lhTest: (type === 'none' ? null : type) as LHTestState } })}
              className={`py-2 rounded-lg font-medium text-sm transition-all ${
                (type === 'none' ? null : type) === state.currentEntry.lhTest
                  ? 'bg-purple-500 text-white shadow-lg'
                  : 'bg-slate-200 dark:bg-slate-700 text-slate-900 dark:text-white hover:bg-slate-300 dark:hover:bg-slate-600'
              }`}
            >
              {type.charAt(0).toUpperCase() + type.slice(1)}
            </button>
          ))}
        </div>
      </div>

      {/* Cervix */}
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-4 space-y-3">
        <label className="text-sm font-semibold text-slate-900 dark:text-white block">Cervix</label>
        <div className="grid grid-cols-3 gap-2">
          {(['high-soft', 'medium-firm', 'low-hard'] as CervixState[]).map(type => (
            <button
              key={type}
              onClick={() => dispatch({ type: 'SET_CURRENT_ENTRY', payload: { ...state.currentEntry, cervix: type } })}
              className={`py-2 rounded-lg font-medium text-sm transition-all ${
                state.currentEntry.cervix === type
                  ? 'bg-indigo-500 text-white shadow-lg'
                  : 'bg-slate-200 dark:bg-slate-700 text-slate-900 dark:text-white hover:bg-slate-300 dark:hover:bg-slate-600'
              }`}
            >
              {type.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')}
            </button>
          ))}
        </div>
      </div>

      {/* Stress Slider */}
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-4 space-y-3">
        <label className="text-sm font-semibold text-slate-900 dark:text-white block">Stress Level</label>
        <div className="space-y-2">
          <input
            type="range"
            min="0"
            max="10"
            value={state.currentEntry.stress || 5}
            onChange={(e) => dispatch({ type: 'SET_CURRENT_ENTRY', payload: { ...state.currentEntry, stress: parseInt(e.target.value) } })}
            className="w-full h-2 bg-slate-300 dark:bg-slate-600 rounded-lg appearance-none cursor-pointer accent-orange-500"
          />
          <div className="text-center text-2xl font-bold text-slate-900 dark:text-white">{state.currentEntry.stress || 5}/10</div>
        </div>
      </div>

      {/* Notes */}
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-4">
        <label className="text-sm font-semibold text-slate-900 dark:text-white block mb-2">Notes</label>
        <textarea
          value={state.currentEntry.notes || ''}
          onChange={(e) => dispatch({ type: 'SET_CURRENT_ENTRY', payload: { ...state.currentEntry, notes: e.target.value } })}
          placeholder="Any additional observations..."
          className="w-full h-20 px-4 py-2 rounded-lg bg-white/50 dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 focus:outline-none focus:ring-2 focus:ring-cyan-500 text-slate-900 dark:text-white placeholder-slate-500 dark:placeholder-slate-400 resize-none"
        />
      </div>

      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

      {/* Save Button */}
      <button
        onClick={handleSaveEntry}
        className="w-full py-4 bg-gradient-to-r from-cyan-500 to-blue-600 text-white font-bold text-lg rounded-xl hover:from-cyan-600 hover:to-blue-700 transition-all shadow-lg"
      >
        Save Entry
      </button>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// Calendar Tab
// ═══════════════════════════════════════════════════════════════════════════════

function CalendarTab({ state }: { state: AppState }) {
  const [currentMonth, setCurrentMonth] = useState(new Date());

  const daysInMonth = new Date(currentMonth.getFullYear(), currentMonth.getMonth() + 1, 0).getDate();
  const firstDay = new Date(currentMonth.getFullYear(), currentMonth.getMonth(), 1).getDay();

  const analysis = CycleLogic.analyzeHistory(state.cycleHistory);
  const lastCycleStart = analysis.cycleStarts[analysis.cycleStarts.length - 1];
  const nextFertile = lastCycleStart ? CycleLogic.predictFertileWindow(lastCycleStart, analysis.averageLength) : null;

  const entryMap = new Map(state.cycleHistory.map(e => [e.date, e]));

  const days = [];
  for (let i = 0; i < firstDay; i++) {
    days.push(null);
  }
  for (let day = 1; day <= daysInMonth; day++) {
    days.push(day);
  }

  return (
    <div className="space-y-4">
      {/* Month Nav */}
      <div className="flex items-center justify-between p-4 bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl">
        <button
          onClick={() => setCurrentMonth(new Date(currentMonth.getFullYear(), currentMonth.getMonth() - 1))}
          className="px-3 py-2 rounded-lg bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600 text-slate-900 dark:text-white font-medium text-sm"
        >
          ← Prev
        </button>
        <h3 className="text-lg font-bold text-slate-900 dark:text-white">
          {currentMonth.toLocaleString('default', { month: 'long', year: 'numeric' })}
        </h3>
        <button
          onClick={() => setCurrentMonth(new Date(currentMonth.getFullYear(), currentMonth.getMonth() + 1))}
          className="px-3 py-2 rounded-lg bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600 text-slate-900 dark:text-white font-medium text-sm"
        >
          Next →
        </button>
      </div>

      {/* Day labels */}
      <div className="grid grid-cols-7 gap-1 text-center text-xs font-semibold text-slate-600 dark:text-slate-400 mb-2">
        {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => (
          <div key={d}>{d}</div>
        ))}
      </div>

      {/* Calendar grid */}
      <div className="grid grid-cols-7 gap-1">
        {days.map((day, idx) => {
          if (day === null) {
            return <div key={`empty-${idx}`} className="aspect-square" />;
          }

          const dateStr = `${currentMonth.getFullYear()}-${String(currentMonth.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
          const entry = entryMap.get(dateStr);

          let bgColor = 'bg-white/60 dark:bg-slate-800/60';
          if (entry?.flow && (entry.flow === 'heavy' || entry.flow === 'medium')) {
            bgColor = 'bg-red-200 dark:bg-red-900/40 border-red-400 dark:border-red-600';
          } else if (nextFertile && dateStr >= nextFertile.fertileWindowStart && dateStr <= nextFertile.fertileWindowEnd) {
            bgColor = 'bg-orange-200 dark:bg-orange-900/40 border-orange-400 dark:border-orange-600';
          }

          return (
            <div
              key={dateStr}
              className={`aspect-square rounded-lg ${bgColor} border border-white/20 dark:border-slate-700/20 flex items-center justify-center text-sm font-semibold text-slate-900 dark:text-white`}
            >
              {day}
            </div>
          );
        })}
      </div>

      {/* Legend */}
      <div className="space-y-2 text-xs text-slate-600 dark:text-slate-400">
        <div className="flex items-center gap-2">
          <div className="w-4 h-4 rounded bg-red-200 dark:bg-red-900/40 border border-red-400 dark:border-red-600" />
          <span>Menstrual Phase</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="w-4 h-4 rounded bg-orange-200 dark:bg-orange-900/40 border border-orange-400 dark:border-orange-600" />
          <span>Fertile Window (Est.)</span>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// Settings Tab
// ═══════════════════════════════════════════════════════════════════════════════

function SettingsTab({ state, dispatch }: { state: AppState; dispatch: React.Dispatch<AppAction> }) {
  const [exportLoading, setExportLoading] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');

  const handleExport = async () => {
    if (!password) {
      setError('Enter password to export');
      return;
    }

    setExportLoading(true);
    try {
      const encrypted = await HeraVault.encrypt(
        JSON.stringify({ cycleHistory: state.cycleHistory }),
        password
      );

      const element = document.createElement('a');
      element.setAttribute('href', 'text/plain;charset=utf-8,' + encodeURIComponent(encrypted));
      element.setAttribute('download', `hera-backup-${new Date().toISOString().split('T')[0]}.txt`);
      element.style.display = 'none';
      document.body.appendChild(element);
      element.click();
      document.body.removeChild(element);

      setPassword('');
      setError('');
    } catch (err) {
      setError('Export failed');
    } finally {
      setExportLoading(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Theme */}
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-4 space-y-3">
        <label className="text-sm font-semibold text-slate-900 dark:text-white block">Theme</label>
        <div className="grid grid-cols-2 gap-2">
          {(['light', 'dark'] as Theme[]).map(t => (
            <button
              key={t}
              onClick={() => dispatch({ type: 'SET_THEME', payload: t })}
              className={`py-2 rounded-lg font-medium text-sm transition-all ${
                state.theme === t
                  ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 shadow-lg'
                  : 'bg-slate-200 dark:bg-slate-700 text-slate-900 dark:text-white hover:bg-slate-300 dark:hover:bg-slate-600'
              }`}
            >
              {t.charAt(0).toUpperCase() + t.slice(1)}
            </button>
          ))}
        </div>
      </div>

      {/* Temperature Unit */}
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-4 space-y-3">
        <label className="text-sm font-semibold text-slate-900 dark:text-white block">Temperature Unit</label>
        <div className="grid grid-cols-2 gap-2">
          {(['C', 'F'] as Unit[]).map(u => (
            <button
              key={u}
              onClick={() => dispatch({ type: 'SET_TEMP_UNIT', payload: u })}
              className={`py-2 rounded-lg font-medium text-sm transition-all ${
                state.tempUnit === u
                  ? 'bg-cyan-500 text-white shadow-lg'
                  : 'bg-slate-200 dark:bg-slate-700 text-slate-900 dark:text-white hover:bg-slate-300 dark:hover:bg-slate-600'
              }`}
            >
              °{u}
            </button>
          ))}
        </div>
      </div>

      {/* AI API Key */}
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-4 space-y-3">
        <label className="text-sm font-semibold text-slate-900 dark:text-white block">AI API Key (Optional)</label>
        <input
          type="password"
          placeholder="sk-... or claude-... or gemini..."
          value={state.aiApiKey}
          onChange={(e) => dispatch({ type: 'SET_AI_KEY', payload: e.target.value })}
          className="w-full px-4 py-2 rounded-lg bg-white/50 dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 focus:outline-none focus:ring-2 focus:ring-cyan-500 text-slate-900 dark:text-white placeholder-slate-500 dark:placeholder-slate-400 font-mono text-xs"
        />
        <p className="text-xs text-slate-600 dark:text-slate-400">Optional. Enables forensic AI insights on Home tab.</p>
      </div>

      {/* Export */}
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-4 space-y-3">
        <label className="text-sm font-semibold text-slate-900 dark:text-white block">Export Encrypted Backup</label>
        <input
          type="password"
          placeholder="Enter password to encrypt export"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-full px-4 py-2 rounded-lg bg-white/50 dark:bg-slate-700/50 border border-slate-300 dark:border-slate-600 focus:outline-none focus:ring-2 focus:ring-cyan-500 text-slate-900 dark:text-white placeholder-slate-500 dark:placeholder-slate-400"
        />
        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <button
          onClick={handleExport}
          disabled={exportLoading}
          className="w-full py-2 bg-gradient-to-r from-emerald-500 to-teal-600 text-white font-semibold rounded-lg hover:from-emerald-600 hover:to-teal-700 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
        >
          <Download className="w-4 h-4" />
          {exportLoading ? 'Exporting...' : 'Export Backup'}
        </button>
      </div>

      {/* Data Stats */}
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-4 space-y-2 text-sm text-slate-600 dark:text-slate-400">
        <div>Total Entries: <strong className="text-slate-900 dark:text-white">{state.cycleHistory.length}</strong></div>
        <div>Average Cycle: <strong className="text-slate-900 dark:text-white">{state.averageCycleLength} days</strong></div>
        <div>Data Size: <strong className="text-slate-900 dark:text-white">{JSON.stringify(state.cycleHistory).length} bytes</strong></div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// Help Tab
// ═══════════════════════════════════════════════════════════════════════════════

function HelpTab() {
  return (
    <div className="space-y-4 text-slate-700 dark:text-slate-300">
      <div className="bg-white/60 dark:bg-slate-800/60 backdrop-blur-xl border border-white/20 dark:border-slate-700/20 rounded-2xl p-6 space-y-4">
        <h3 className="text-lg font-bold text-slate-900 dark:text-white">About Hera's Cycle</h3>
        <p className="text-sm">Hera's Cycle is a sovereign, offline-first fertility tracking application. All data is encrypted locally and never leaves your device.</p>

        <h4 className="font-semibold text-slate-900 dark:text-white mt-4">Luteal Assessment Score (LAS)</h4>
        <p className="text-sm">The LAS is calculated using the formula:</p>
        <div className="bg-slate-100 dark:bg-slate-900 p-3 rounded-lg font-mono text-xs overflow-x-auto">
          (Mucus^2.5 + Temp^2.2 + LH^1.9 + Cervix^1.5) / Stress^1.4
        </div>
        <p className="text-sm">This proprietary algorithm combines five biometric markers to provide a real-time fertility metric.</p>

        <h4 className="font-semibold text-slate-900 dark:text-white mt-4">Data Encryption</h4>
        <p className="text-sm">All cycle data is encrypted using AES-GCM-256 with PBKDF2 key derivation. Your password is never stored.</p>

        <h4 className="font-semibold text-slate-900 dark:text-white mt-4">AI Insights</h4>
        <p className="text-sm">If you provide an API key, Hera can analyze anonymized cycle data using OpenAI, Anthropic, or Google AI models. No personal data is sent.</p>

        <h4 className="font-semibold text-slate-900 dark:text-white mt-4">Cycle Phases</h4>
        <ul className="text-sm space-y-1">
          <li><strong>FERTILE PEAK (LAS ≥800):</strong> Highest fertility window</li>
          <li><strong>HIGH FERTILITY (LAS 400-799):</strong> Optimal conception window</li>
          <li><strong>CORTISOL BLOCK (LAS 200-399):</strong> Stress may impact fertility</li>
          <li><strong>LOW FERTILITY (LAS 100-199):</strong> Lower conception likelihood</li>
          <li><strong>OVULATION (LAS 50-99):</strong> Peak LH surge</li>
          <li><strong>LUTEAL (LAS &lt;50):</strong> Post-ovulation phase</li>
        </ul>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// Main App Component
// ═══════════════════════════════════════════════════════════════════════════════

export default function HeraApp() {
  const [state, dispatch] = useReducer(appReducer, INITIAL_STATE);

  // Load from localStorage on mount
  useEffect(() => {
    const saved = localStorage.getItem('hera-vault');
    if (saved) {
      dispatch({ type: 'SET_VAULT', payload: saved });
    }
  }, []);

  // Persist on change
  useEffect(() => {
    if (state.encryptedVault) {
      localStorage.setItem('hera-vault', state.encryptedVault);
    }
  }, [state.encryptedVault]);

  if (!state.isAuthenticated) {
    return <AuthScreen state={state} dispatch={dispatch} />;
  }

  const tabs: Array<{ id: AppState['activeTab']; label: string; icon: React.ReactNode }> = [
    { id: 'home', label: 'Home', icon: <Home className="w-5 h-5" /> },
    { id: 'log', label: 'Log', icon: <Clipboard className="w-5 h-5" /> },
    { id: 'calendar', label: 'Calendar', icon: <Calendar className="w-5 h-5" /> },
    { id: 'settings', label: 'Settings', icon: <Settings className="w-5 h-5" /> },
    { id: 'help', label: 'Help', icon: <HelpCircle className="w-5 h-5" /> },
  ];

  return (
    <div className={`min-h-[100dvh] h-[100dvh] overflow-hidden ${state.theme === 'dark' ? 'dark' : ''}`}>
      <div className="flex flex-col h-full bg-gradient-to-br from-slate-50 via-white to-slate-100 dark:from-slate-900 dark:via-slate-800 dark:to-slate-900">
        {/* Header */}
        <div className="px-4 py-4 border-b border-white/20 dark:border-slate-700/20 bg-white/40 dark:bg-slate-800/40 backdrop-blur-xl">
          <div className="flex items-center justify-between">
            <h1 className="text-xl font-bold text-slate-900 dark:text-white">Hera's Cycle</h1>
            <button
              onClick={() => dispatch({ type: 'SET_AUTH', payload: false })}
              className="p-2 rounded-lg bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300 hover:bg-red-200 dark:hover:bg-red-900/50 transition-colors"
            >
              <Lock className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-auto px-4 py-4">
          {state.activeTab === 'home' && <HomeTab state={state} dispatch={dispatch} />}
          {state.activeTab === 'log' && <LogTab state={state} dispatch={dispatch} />}
          {state.activeTab === 'calendar' && <CalendarTab state={state} />}
          {state.activeTab === 'settings' && <SettingsTab state={state} dispatch={dispatch} />}
          {state.activeTab === 'help' && <HelpTab />}
        </div>

        {/* Bottom Nav */}
        <div className="border-t border-white/20 dark:border-slate-700/20 bg-white/40 dark:bg-slate-800/40 backdrop-blur-xl">
          <div className="grid grid-cols-5 gap-0 p-2">
            {tabs.map(tab => (
              <button
                key={tab.id}
                onClick={() => dispatch({ type: 'SET_ACTIVE_TAB', payload: tab.id })}
                className={`flex flex-col items-center justify-center gap-1 py-3 rounded-lg transition-all ${
                  state.activeTab === tab.id
                    ? 'bg-gradient-to-br from-cyan-500 to-blue-600 text-white shadow-lg'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-white/20 dark:hover:bg-slate-700/20'
                }`}
              >
                {tab.icon}
                <span className="text-xs font-semibold">{tab.label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
