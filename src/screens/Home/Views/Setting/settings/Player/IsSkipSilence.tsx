import { updateSetting } from '@/core/common'
import { useI18n } from '@/lang'
import { createStyle } from '@/utils/tools'
import { memo } from 'react'
import { View } from 'react-native'
import { useSettingValue } from '@/store/setting/hook'


import CheckBoxItem from '../../components/CheckBoxItem'

export default memo(() => {
  const t = useI18n()
  const skipSilence = useSettingValue('player.skipSilence')
  const setSkipSilence = (skipSilence: boolean) => {
    updateSetting({ 'player.skipSilence': skipSilence })
  }

  return (
    <View style={styles.content}>
      <CheckBoxItem
        check={skipSilence}
        onChange={setSkipSilence}
        helpDesc={t('setting_player_skip_silence_tip')}
        label={t('setting_player_skip_silence')}
      />
    </View>
  )
})


const styles = createStyle({
  content: {
    marginTop: 5,
  },
})
