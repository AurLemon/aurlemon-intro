import { request } from 'node:https'
import { request as httpRequest } from 'node:http'
import decodeIco from 'decode-ico'
import sharp from 'sharp'
import { resolvePublicCaptureAddresses } from './friend-link-capture'
import { ensureImageBase64 } from './social-validators'
import { getFriendLinkImageMime } from '~/shared/utils/friend-link-image'

// Pin each connection to a validated address. Redirects are validated separately.
const download = async (
	value: string,
	signal: AbortSignal,
	redirects = 0,
): Promise<{ bytes: Buffer; url: string }> => {
	if (redirects > 4) throw new Error('Too many icon redirects.')
	const addresses = await resolvePublicCaptureAddresses(value)
	const url = new URL(value)
	const address = addresses.find((a) => a.family === 4) ?? addresses[0]!
	return new Promise((resolve, reject) => {
		const req = (url.protocol === 'https:' ? request : httpRequest)(
			url,
			{
				signal,
				headers: {
					'User-Agent': 'AurLemon-Intro/1.0',
					Accept: 'text/html,image/*',
				},
				agent: false,
				family: address.family,
				lookup: (_host, _options, callback) =>
					callback(null, address.address, address.family),
			},
			(response) => {
				if (
					[301, 302, 303, 307, 308].includes(response.statusCode ?? 0) &&
					response.headers.location
				) {
					response.destroy()
					try {
						resolve(
							download(
								new URL(response.headers.location, url).href,
								signal,
								redirects + 1,
							),
						)
					} catch (error) {
						reject(error)
					}
					return
				}
				if (response.statusCode !== 200) {
					response.destroy()
					reject(new Error('Icon request failed.'))
					return
				}
				const chunks: Buffer[] = []
				let size = 0
				response.on('data', (chunk: Buffer) => {
					size += chunk.length
					if (size > 3 * 1024 * 1024) {
						response.destroy(new Error('Icon response is too large.'))
						return
					}
					chunks.push(chunk)
				})
				response.on('error', reject)
				response.on('end', () =>
					resolve({ bytes: Buffer.concat(chunks), url: url.href }),
				)
			},
		)
		req.on('error', reject)
		req.end()
	})
}

export const fetchFriendLinkIcon = async (url: string): Promise<string> => {
	const signal = AbortSignal.timeout(20_000)
	const candidates: string[] = []
	let base = url
	try {
		const page = await download(url, signal)
		base = page.url
		const html = page.bytes
			.toString('utf8')
			.split(/<\/head>/i, 1)[0]!
			.slice(0, 262144)
		for (const tag of html.match(/<link\b[^<>]{1,4096}>/gi) ?? []) {
			const attributes = new Map<string, string>()
			for (const match of tag.matchAll(
				/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g,
			))
				attributes.set(
					match[1]!.toLowerCase(),
					match[2] ?? match[3] ?? match[4] ?? '',
				)
			if (
				/(?:^|\s)(?:icon|apple-touch-icon)(?:\s|$)/i.test(
					attributes.get('rel') ?? '',
				) &&
				attributes.get('href')
			)
				candidates.push(
					new URL(attributes.get('href')!.replaceAll('&amp;', '&'), base).href,
				)
		}
	} catch {
		/* The conventional favicon can still work when HTML is unavailable. */
	}
	candidates.sort(
		(a, b) => Number(b.includes('.svg')) - Number(a.includes('.svg')),
	)
	candidates.splice(7, Infinity, new URL('/favicon.ico', base).href)
	for (const candidate of [...new Set(candidates)].slice(0, 8)) {
		try {
			const { bytes } = await download(candidate, signal)
			const mime = getFriendLinkImageMime(bytes)
			if (mime)
				return await ensureImageBase64(
					`data:${mime};base64,${bytes.toString('base64')}`,
				)
			if (bytes.length >= 6 && bytes.readUInt32LE(0) === 0x00010000) {
				const count = bytes.readUInt16LE(4)
				if (!count || count > 32) continue
				for (let i = 0; i < count; i++) {
					const offset = bytes.readUInt32LE(18 + i * 16)
					const size = bytes.readUInt32LE(14 + i * 16)
					if (offset + size > bytes.length || size < 26)
						throw new Error('Invalid icon frame')
				}
				const frames = decodeIco(bytes)
				const frame = frames.sort(
					(a, b) => b.width * b.height - a.width * a.height,
				)[0]
				if (frame?.type === 'png')
					return await ensureImageBase64(
						`data:image/png;base64,${Buffer.from(frame.data).toString('base64')}`,
					)
				if (frame?.type === 'bmp') {
					const image = await sharp(Buffer.from(frame.data), {
						raw: { width: frame.width, height: frame.height, channels: 4 },
					})
						.png()
						.toBuffer()
					return await ensureImageBase64(
						`data:image/png;base64,${image.toString('base64')}`,
					)
				}
			}
		} catch {
			if (signal.aborted) break
		}
	}
	throw createError({
		statusCode: 422,
		statusMessage: 'FRIEND_LINK_ICON_FETCH_FAILED',
	})
}
