import { Modal, NativeSelect, type ModalProps, type NativeSelectProps } from '@mantine/core'
import type { ComponentProps, ReactNode } from 'react'
import { useInterfaceLocale } from '../locale-provider'
import { Icon } from './lucide'
import './dialog.css'

type DialogProps = Pick<ModalProps, 'opened' | 'onClose' | 'children' | 'returnFocus' | 'onExitTransitionEnd' | 'closeOnClickOutside'> & {
  title: string
  icon: ComponentProps<typeof Icon>['name']
  busy?: boolean
  wide?: boolean
}

export function Dialog({ title, icon, wide, busy, closeOnClickOutside = true, ...props }: DialogProps) {
  const { locale } = useInterfaceLocale()
  return <Modal {...props} centered size={wide ? 490 : 410} padding={0}
    classNames={{ content: 'pp-dialog' }} closeOnClickOutside={!busy && closeOnClickOutside}
    closeOnEscape={!busy} closeButtonProps={{ disabled: busy, 'aria-label': locale === 'ru' ? 'Закрыть' : 'Close' }}
    overlayProps={{ backgroundOpacity: .48, blur: 2 }}
    title={<><span className="pp-dialog-icon"><Icon name={icon} size={17} /></span>{title}</>} />
}

export function DialogSelect(props: NativeSelectProps) {
  return <NativeSelect {...props} rightSection={<Icon name="chevron-down" size={15} />} />
}

export function DialogActions({ children }: { children: ReactNode }) {
  return <div className="pp-dialog-actions">{children}</div>
}
