import { Vibration } from 'react-native';
import * as Haptics from 'expo-haptics';

export const hapticService = {
  /**
   * Light tactile feedback for standard button taps and mode switching
   */
  async tap(): Promise<void> {
    try {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch {
      // Safe fallback if haptics unavailable on simulator/web
    }
  },

  /**
   * Medium impact when starting an action (e.g. capturing snapshot or mic active)
   */
  async triggerStart(): Promise<void> {
    try {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    } catch {}
  },

  /**
   * Heavy impact for important toggles (e.g. continuous scan started)
   */
  async triggerHeavy(): Promise<void> {
    try {
      await Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
    } catch {}
  },

  /**
   * Success notification when AI completes analysis
   */
  async success(): Promise<void> {
    try {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch {}
  },

  /**
   * Urgent warning vibration when a physical hazard is detected
   */
  async warning(): Promise<void> {
    try {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    } catch {}
  },

  /**
   * Danger ahead: about a second of the strongest vibration the phone has.
   * iOS ignores durations, so the pattern is two full-length buzzes back to back.
   */
  danger(): void {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy).catch(() => {});
    Vibration.vibrate([0, 500]);
  },

  /**
   * Guidance stopped working: two slow, separate buzzes that do not feel like danger
   */
  guidanceLost(): void {
    Vibration.vibrate([0, 1100]);
  },

  /**
   * Error vibration when action fails
   */
  async error(): Promise<void> {
    try {
      await Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } catch {}
  },

  /**
   * Selection tick for cycling through modes
   */
  async selection(): Promise<void> {
    try {
      await Haptics.selectionAsync();
    } catch {}
  },
};
