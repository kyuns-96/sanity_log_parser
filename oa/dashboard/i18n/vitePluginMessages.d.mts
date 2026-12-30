import type { Plugin } from 'vite'
import type { BabelOptions } from '@vitejs/plugin-react'

export const koreanMessagesBabel: (id: string) => BabelOptions
export function missingMessagesReport(): Plugin
