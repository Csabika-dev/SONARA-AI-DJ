// EN / HU switch. The choice is remembered (src/storage.js) and wins over the device language.
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { LOCALES } from '../i18n/index.js';
import { chooseLocale, useLocale, useT } from '../i18n/react';
import { colors, radius, space } from '../theme';

export function LanguageSwitch({ style }) {
  const locale = useLocale();
  const t = useT();
  return (
    <View style={[styles.wrap, style]} accessibilityRole="radiogroup" accessibilityLabel={t('language.switchA11y')}>
      {LOCALES.map((id) => {
        const active = id === locale;
        return (
          <Pressable
            key={id}
            onPress={() => chooseLocale(id)}
            hitSlop={6}
            accessibilityRole="radio"
            accessibilityLabel={t(`language.${id}`)}
            accessibilityState={{ checked: active }}
            style={({ pressed }) => [styles.opt, active && styles.optActive, { opacity: pressed ? 0.8 : 1 }]}
          >
            <Text style={[styles.text, active && styles.textActive]}>{id.toUpperCase()}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    alignSelf: 'flex-start',
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceHi,
    padding: 3,
  },
  opt: { paddingVertical: 6, paddingHorizontal: space(3), borderRadius: radius.pill },
  optActive: { backgroundColor: colors.accentDeep },
  text: { color: colors.muted, fontSize: 13, fontWeight: '700', letterSpacing: 1 },
  textActive: { color: colors.text },
});
