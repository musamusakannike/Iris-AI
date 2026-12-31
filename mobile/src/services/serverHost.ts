import Constants from 'expo-constants';
import { Platform } from 'react-native';

const SERVER_PORT = 5000;

/**
 * Where the IRIS server runs, without a trailing slash.
 * In development the server is on the same computer as the Expo dev server, so its address
 * is reused. Set EXPO_PUBLIC_API_URL for tunnels, other hosts and production builds.
 */
const resolveServerUrl = (): string => {
  const override = process.env.EXPO_PUBLIC_API_URL?.trim();
  if (override) return override.replace(/\/+$/, '').replace(/\/api\/v1$/, '');

  const devHost = Constants.expoConfig?.hostUri?.split(':')[0];
  const isLoopback = !devHost || devHost === 'localhost' || devHost === '127.0.0.1';
  // The Android emulator reaches the host computer through 10.0.2.2
  const host = isLoopback ? (Platform.OS === 'android' ? '10.0.2.2' : 'localhost') : devHost;
  return `http://${host}:${SERVER_PORT}`;
};

export const DEFAULT_SERVER_URL = resolveServerUrl();
