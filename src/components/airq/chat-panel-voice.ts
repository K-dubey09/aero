'use client'

/**
 * Voice-input hook for the AERO chat panel. Records a MediaRecorder clip
 * (audio/webm when supported, hard-capped at 15 s to keep the payload small),
 * base64-encodes it and posts it to /api/asr; the returned transcript is
 * handed to `onTranscript` so the caller can send it as a chat message. Owns
 * the media-stream lifecycle and stops all tracks on unmount.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { apiPost, ApiError } from '@/lib/api/client'
import { endpoints } from '@/lib/api/endpoints'

interface VoiceRecorder {
  recording: boolean
  transcribing: boolean
  startRecording: () => Promise<void>
  stopRecording: () => void
}

/** @param onTranscript invoked with the recognized text once transcription succeeds */
export function useVoiceRecorder(onTranscript: (text: string) => Promise<void> | void): VoiceRecorder {
  const [recording, setRecording] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const streamRef = useRef<MediaStream | null>(null)

  useEffect(() => () => {
    streamRef.current?.getTracks().forEach((t) => t.stop())
  }, [])

  const stopRecording = useCallback(() => {
    recorderRef.current?.stop()
    setRecording(false)
  }, [])

  const startRecording = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      streamRef.current = stream
      chunksRef.current = []
      const mime = MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : ''
      const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream)
      rec.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data) }
      rec.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop())
        const blob = new Blob(chunksRef.current, { type: mime || 'audio/webm' })
        if (blob.size < 1200) {
          toast.error('No speech captured — try again closer to the mic.')
          return
        }
        setTranscribing(true)
        try {
          const buf = await blob.arrayBuffer()
          let binary = ''
          const bytes = new Uint8Array(buf)
          const chunk = 0x8000
          for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
          }
          const b64 = btoa(binary)
          const json = await apiPost<{ text?: string; error?: string }>(endpoints.asr(), { audio: b64, mime: blob.type }).catch((e) => {
            throw new Error(e instanceof ApiError && e.detail ? e.detail : 'Transcription failed')
          })
          if (!json.text) throw new Error(json.error ?? 'Transcription failed')
          toast.success('Voice captured')
          await onTranscript(json.text)
        } catch (e) {
          toast.error(e instanceof Error ? e.message : 'Voice recognition unavailable right now')
        } finally {
          setTranscribing(false)
        }
      }
      recorderRef.current = rec
      rec.start()
      setRecording(true)
      // hard cap at 15 s to keep payload small
      setTimeout(() => { if (recorderRef.current?.state === 'recording') stopRecording() }, 15000)
    } catch {
      toast.error('Microphone permission denied — type your question instead.')
    }
  }, [onTranscript, stopRecording])

  return { recording, transcribing, startRecording, stopRecording }
}
