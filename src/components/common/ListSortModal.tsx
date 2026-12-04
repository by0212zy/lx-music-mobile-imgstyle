import { forwardRef, useImperativeHandle, useRef, useState } from 'react'
import ConfirmAlert, { type ConfirmAlertType } from './ConfirmAlert'
import Text from './Text'
import { InteractionManager, View } from 'react-native'
import { createStyle } from '@/utils/tools'
import { useI18n } from '@/lang'
import CheckBox from './CheckBox'
import type { ListSortField, ListSortInfo, ListSortType } from '@/utils/listSort'

const fieldNames: ListSortField[] = ['original', 'name', 'singer', 'time']
const fieldTypes: ListSortType[] = ['up', 'down']

const fieldLabelKey = {
  original: 'list_sort_new_original',
  name: 'list_sort_modal_by_name',
  singer: 'list_sort_modal_by_singer',
  time: 'list_sort_modal_by_time',
} as const
const typeLabelKey = {
  up: 'list_sort_modal_by_up',
  down: 'list_sort_modal_by_down',
} as const

const Item = ({ labelKey, isActive, change }: {
  labelKey: Parameters<ReturnType<typeof useI18n>>[0]
  isActive: boolean
  change: () => void
}) => {
  const t = useI18n()
  return (
    <CheckBox
      marginBottom={3}
      check={isActive}
      label={t(labelKey)}
      onChange={() => { change() }} need />
  )
}

export interface ListSortModalType {
  show: (current: ListSortInfo | undefined, onConfirm: (info: ListSortInfo) => void) => void
}

export default forwardRef<ListSortModalType, {}>((props, ref) => {
  const t = useI18n()
  const alertRef = useRef<ConfirmAlertType>(null)
  const [visible, setVisible] = useState(false)
  const [field, setField] = useState<ListSortField>('original')
  const [type, setType] = useState<ListSortType>('up')
  const confirmRef = useRef<(info: ListSortInfo) => void>(() => {})

  const handleShow = () => {
    alertRef.current?.setVisible(true)
  }

  useImperativeHandle(ref, () => ({
    show(current, onConfirm) {
      setField(current?.field ?? 'original')
      setType(current?.type ?? 'up')
      confirmRef.current = onConfirm
      if (visible) handleShow()
      else {
        setVisible(true)
        requestAnimationFrame(() => {
          handleShow()
        })
      }
    },
  }))

  const handleConfirm = () => {
    confirmRef.current?.({ field, type })
    void InteractionManager.runAfterInteractions(() => {
      alertRef.current?.setVisible(false)
    })
  }

  return (
    visible
      ? <ConfirmAlert
          ref={alertRef}
          title={t('list_sort_new_title')}
          onConfirm={handleConfirm}
        >
          <View style={styles.content}>
            <View style={styles.formSection}>
              <Text>{t('list_sort_modal_by_field')}</Text>
              <View style={styles.formList}>
                {fieldNames.map(n => <Item key={n} labelKey={fieldLabelKey[n]} isActive={field == n} change={() => { setField(n) }} />)}
              </View>
            </View>
            <View style={styles.formSection}>
              <Text>{t('list_sort_modal_by_type')}</Text>
              <View style={styles.formList}>
                {fieldTypes.map(n => <Item key={n} labelKey={typeLabelKey[n]} isActive={type == n} change={() => { setType(n) }} />)}
              </View>
            </View>
          </View>
        </ConfirmAlert>
      : null
  )
})

const styles = createStyle({
  content: {
    flexGrow: 1,
    flexShrink: 1,
    flexDirection: 'column',
    paddingTop: 5,
  },
  formSection: {
    marginBottom: 15,
  },
  formList: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
})
