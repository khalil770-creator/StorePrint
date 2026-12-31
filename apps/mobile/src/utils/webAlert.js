/**
 * React Native's Alert.alert is a no-op on react-native-web, so errors and
 * confirmations (e.g. "You must be physically present at the store") never show
 * in the browser. This shim maps Alert.alert to the browser's native dialogs.
 * Native iOS/Android keep the real Alert. Import once, before the app renders.
 */
import { Alert, Platform } from 'react-native';

if (Platform.OS === 'web' && typeof window !== 'undefined') {
  Alert.alert = (title, message, buttons) => {
    const text = [title, message].filter(Boolean).join('\n\n');
    const list = Array.isArray(buttons) ? buttons : [];

    // Info alert: no buttons or a single button -> plain OK dialog
    if (list.length <= 1) {
      window.alert(text);
      if (list[0] && typeof list[0].onPress === 'function') list[0].onPress();
      return;
    }

    // Confirmation: OK runs the action button, Cancel runs the cancel button
    const cancelBtn = list.find(b => b.style === 'cancel') || list[0];
    const actionBtn = [...list].reverse().find(b => b !== cancelBtn) || list[list.length - 1];
    const chosen = window.confirm(text) ? actionBtn : cancelBtn;
    if (chosen && typeof chosen.onPress === 'function') chosen.onPress();
  };
}
