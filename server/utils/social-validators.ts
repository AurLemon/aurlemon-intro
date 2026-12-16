import sharp from 'sharp'
import { SaxesParser } from 'saxes'
import {
	FRIEND_LINK_IMAGE_MAX_BYTES,
	getFriendLinkImageMime,
} from '~/shared/utils/friend-link-image'

export const ensureNonEmptyString = (
	value: unknown,
	message: string,
	maxLength = 500,
): string => {
	if (typeof value !== 'string') {
		throw createError({
			statusCode: 400,
			statusMessage: message,
		})
	}

	const trimmed = value.trim()

	if (!trimmed || trimmed.length > maxLength) {
		throw createError({
			statusCode: 400,
			statusMessage: message,
		})
	}

	return trimmed
}

export const ensureValidUrl = (value: unknown, message: string): string => {
	const normalized = ensureNonEmptyString(value, message, 500)

	try {
		const parsed = new URL(normalized)

		if (!['http:', 'https:'].includes(parsed.protocol)) {
			throw new Error('Invalid protocol')
		}

		return parsed.toString()
	} catch {
		throw createError({
			statusCode: 400,
			statusMessage: message,
		})
	}
}

// Parse without serializing so accepted SVGs retain their original bytes.
const validateFriendLinkSvg = (bytes: Buffer) => {
	const reject = (): never => {
		throw new Error('Invalid SVG')
	}
	const parser = new SaxesParser({ xmlns: true })
	let root = true
	const checkStyle = (value: string) => {
		const css = value.replace(/url\(\s*["']?#[\w.:-]+["']?\s*\)/gi, '')
		if (/@import|url\s*\(/i.test(css)) reject()
	}
	parser.on('doctype', reject)
	parser.on('processinginstruction', reject)
	parser.on('opentag', (tag) => {
		if (
			root &&
			(tag.local !== 'svg' || tag.uri !== 'http://www.w3.org/2000/svg')
		)
			reject()
		root = false
		if (
			/^(script|foreignobject|iframe|object|embed|animate.*|set)$/i.test(
				tag.local,
			)
		)
			reject()
		for (const { local, value } of Object.values(tag.attributes)) {
			if (
				/^on/i.test(local) ||
				(/^(href|src)$/i.test(local) && !value.trimStart().startsWith('#'))
			)
				reject()
			checkStyle(value)
		}
	})
	parser.on('text', checkStyle)
	parser.on('cdata', checkStyle)
	parser.write(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).close()
}

export const ensureImageBase64 = async (value: unknown): Promise<string> => {
	const fail = (statusMessage: string): never => {
		throw createError({ statusCode: 400, statusMessage })
	}
	if (typeof value !== 'string' || !value.trim())
		return fail('INVALID_IMAGE_BASE64')
	const normalized = value.trim()
	if (normalized.length > Math.ceil(FRIEND_LINK_IMAGE_MAX_BYTES / 3) * 4 + 64)
		return fail('IMAGE_TOO_LARGE')
	const match = normalized.match(
		/^data:(image\/(?:svg\+xml|webp|avif|png|jpeg|jpg));base64,([A-Za-z0-9+/]+={0,2})$/i,
	)
	if (!match) return fail('UNSUPPORTED_FRIEND_LINK_IMAGE_FORMAT')
	const bytes = Buffer.from(match[2]!, 'base64')
	if (bytes.length > FRIEND_LINK_IMAGE_MAX_BYTES) return fail('IMAGE_TOO_LARGE')
	if (
		!bytes.length ||
		bytes.toString('base64').replace(/=+$/, '') !== match[2]!.replace(/=+$/, '')
	)
		return fail('INVALID_IMAGE_BASE64')
	const mime = getFriendLinkImageMime(bytes)
	if (
		!mime ||
		mime !== match[1]!.toLowerCase().replace('image/jpg', 'image/jpeg')
	)
		return fail('UNSUPPORTED_FRIEND_LINK_IMAGE_FORMAT')
	try {
		if (mime === 'image/svg+xml') {
			validateFriendLinkSvg(bytes)
			return `data:image/svg+xml;base64,${bytes.toString('base64')}`
		}
		const image = await sharp(bytes)
			.rotate()
			.resize({ width: 256, height: 256, fit: 'outside' })
			.webp({ quality: 90 })
			.toBuffer()
		return `data:image/webp;base64,${image.toString('base64')}`
	} catch {
		return fail('INVALID_IMAGE_BASE64')
	}
}

export const ensureOptionalAutoUpdateIcon = (
	value: unknown,
): boolean | undefined => {
	if (value === undefined || typeof value === 'boolean') return value
	throw createError({
		statusCode: 400,
		statusMessage: 'INVALID_FRIEND_LINK_ICON_SETTING',
	})
}

export const ensureOptionalImageBase64 = async (
	value: unknown,
): Promise<string | null> => {
	if (value === undefined || value === null) {
		return null
	}

	if (typeof value !== 'string') return ensureImageBase64(value)

	const trimmed = value.trim()

	if (!trimmed) {
		return null
	}

	return ensureImageBase64(trimmed)
}
