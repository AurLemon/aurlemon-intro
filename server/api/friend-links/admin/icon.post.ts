import { requireAdminUser } from '~/server/utils/user-auth'
import { ensureValidUrl } from '~/server/utils/social-validators'
import { fetchFriendLinkIcon } from '~/server/utils/friend-link-icon'
import prisma from '~/lib/prisma'
export default defineEventHandler(async (event) => {
	await requireAdminUser(event)
	const body = await readBody<{ url?: unknown; id?: unknown }>(event)
	let url: string
	let updatedAt: Date | undefined
	if (body?.id !== undefined) {
		if (typeof body.id !== 'string')
			throw createError({
				statusCode: 400,
				statusMessage: 'FRIEND_LINK_NOT_FOUND',
			})
		const link = await prisma.friendLink.findFirst({
			where: { id: body.id, isActive: true },
			select: { updatedAt: true, id: true, url: true },
		})
		if (!link)
			throw createError({
				statusCode: 404,
				statusMessage: 'FRIEND_LINK_NOT_FOUND',
			})
		updatedAt = link.updatedAt
		url = link.url
	} else url = ensureValidUrl(body?.url, 'INVALID_FRIEND_LINK_URL')
	const imageBase64 = await fetchFriendLinkIcon(url)
	if (typeof body?.id === 'string') {
		const now = new Date()
		const result = await prisma.friendLink.updateMany({
			where: { id: body.id, updatedAt, url, isActive: true },
			data: {
				imageBase64,
				iconUpdatedAt: now,
				iconAttemptedAt: now,
			},
		})
		if (!result.count)
			throw createError({
				statusCode: 404,
				statusMessage: 'FRIEND_LINK_NOT_FOUND',
			})
	}
	return { imageBase64 }
})
