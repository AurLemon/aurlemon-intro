import { normalizeOwnerUsername } from '~/server/services/friend-link-owner.service'
import { createFriendLinkDirectly } from '~/server/services/friend-link.service'
import { fetchFriendLinkIcon } from '~/server/utils/friend-link-icon'
import { requireAdminUser } from '~/server/utils/user-auth'
import {
	ensureNonEmptyString,
	ensureOptionalImageBase64,
	ensureOptionalAutoUpdateIcon,
	ensureValidUrl,
} from '~/server/utils/social-validators'

export default defineEventHandler(async (event) => {
	const currentUser = await requireAdminUser(event)
	const body = await readBody(event)

	const autoUpdateIcon = ensureOptionalAutoUpdateIcon(body?.autoUpdateIcon)
	const url = ensureValidUrl(body?.url, 'INVALID_FRIEND_LINK_URL')
	let imageBase64 = await ensureOptionalImageBase64(body?.imageBase64)
	const iconAttemptedAt = autoUpdateIcon ? new Date() : null
	let iconUpdatedAt: Date | null = null
	if (autoUpdateIcon && !imageBase64) {
		try {
			imageBase64 = await fetchFriendLinkIcon(url)
			iconUpdatedAt = iconAttemptedAt
		} catch (error) {
			console.warn('FRIEND_LINK_ICON_FETCH_FAILED', {
				error: error instanceof Error ? error.message : String(error),
			})
		}
	}
	await createFriendLinkDirectly(currentUser, {
		autoUpdateIcon,
		name: ensureNonEmptyString(body?.name, 'INVALID_FRIEND_LINK_NAME', 120),
		url,
		desc: ensureNonEmptyString(body?.desc, 'INVALID_FRIEND_LINK_DESC', 300),
		imageBase64,
		iconAttemptedAt,
		iconUpdatedAt,
		ownerGithubLogin:
			body?.ownerGithubLogin === undefined
				? undefined
				: normalizeOwnerUsername(body.ownerGithubLogin, 'GITHUB'),
		ownerLinuxDoUsername:
			body?.ownerLinuxDoUsername === undefined
				? undefined
				: normalizeOwnerUsername(body.ownerLinuxDoUsername, 'LINUX_DO'),
	})

	return {
		ok: true,
	}
})
