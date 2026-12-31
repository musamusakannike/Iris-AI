import { useIrisStore } from '../store/useIrisStore';
import { hapticService } from './haptics';
import { liveAudio } from './liveAudio';
import { speechService } from './speech';

/** An instruction older than this describes a place the user has already left */
const GUIDE_EXPIRES_MS = 4000;
let guideTimer: ReturnType<typeof setTimeout> | undefined;

/** Things IRIS says by itself in Live mode. Danger always wins over whatever is being said. */
export const alerts = {
  danger(say: string): void {
    const { hazardVibration, hazardAlertSound } = useIrisStore.getState().settings;
    // Instructions for the situation before this one no longer apply
    clearTimeout(guideTimer);
    if (hazardVibration) hapticService.danger();
    if (!hazardAlertSound) return;
    liveAudio.interrupt();
    speechService.speakAlert(say);
  },

  /**
   * What to do next. Never cuts off a warning: advice about a danger comes straight after it,
   * and other instructions wait briefly for a gap in the conversation.
   */
  guide(say: string, isForDanger: boolean, isUserTalking: () => boolean): void {
    if (isForDanger && !useIrisStore.getState().settings.hazardAlertSound) return;
    clearTimeout(guideTimer);
    const expiresAt = Date.now() + GUIDE_EXPIRES_MS;
    const attempt = (): void => {
      if (Date.now() > expiresAt) return;
      const isBusy = isForDanger
        ? speechService.isAlerting()
        : speechService.getSpeakingStatus() || liveAudio.isPlaying() || isUserTalking();
      if (isBusy) {
        guideTimer = setTimeout(attempt, 100);
        return;
      }
      liveAudio.interrupt();
      if (!isForDanger) hapticService.tap();
      useIrisStore.setState({ liveSaid: say });
      void speechService.announce(say);
    };
    attempt();
  },

  cancelGuide(): void {
    clearTimeout(guideTimer);
  },

  /** Nice to know, so it is dropped rather than queued when anyone is talking */
  notice(say: string): void {
    if (liveAudio.isPlaying() || speechService.getSpeakingStatus()) return;
    hapticService.tap();
    void speechService.announce(say);
  },

  /** Not optional: without this, silence would sound like "nothing to worry about" */
  guidanceProblem(say: string): void {
    hapticService.guidanceLost();
    if (speechService.isAlerting()) return;
    liveAudio.interrupt();
    speechService.speakAlert(say);
  },
};
