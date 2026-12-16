import { normalizeOwnerUsername } from '~/server/services/friend-link-owner.service'
import { approveFriendLinkApplication } from '~/server/services/friend-link.service'
import { requireAdminUser } from '~/server/utils/user-auth'
import {
	ensureNonEmptyString,
	ensureOptionalImageBase64,
	ensureOptionalAutoUpdateIcon,
	ensureValidUrl,
} from '~/server/utils/social-validators'

export default defineEventHandler(async (event) => {
	const currentUser = await requireAdminUser(event)
	const applicationId = getRouterParam(event, 'id')
	const body = await readBody<Record<string, unknown>>(event)

	if (!applicationId) {
		throw createError({
			statusCode: 400,
			statusMessage: 'FRIEND_LINK_APPLICATION_NOT_FOUND',
		})
	}

	const hasEditedPayload = body && Object.keys(body).length > 0
	await approveFriendLinkApplication(
		applicationId,
		currentUser,
		hasEditedPayload
			? {
					name: ensureNonEmptyString(
						body.name,
						'INVALID_FRIEND_LINK_NAME',
						120,
					),
					url: ensureValidUrl(body.url, 'INVALID_FRIEND_LINK_URL'),
					desc: ensureNonEmptyString(
						body.desc,
						'INVALID_FRIEND_LINK_DESC',
						300,
					),
					autoUpdateIcon: ensureOptionalAutoUpdateIcon(body?.autoUpdateIcon),
					imageBase64: await ensureOptionalImageBase64(body.imageBase64),
					ownerGithubLogin:
						body?.ownerGithubLogin === undefined
							? undefined
							: normalizeOwnerUsername(body.ownerGithubLogin, 'GITHUB'),
					ownerLinuxDoUsername:
						body?.ownerLinuxDoUsername === undefined
							? undefined
							: normalizeOwnerUsername(body.ownerLinuxDoUsername, 'LINUX_DO'),
				}
			: undefined,
	)

	return {
		ok: true,
	}
})
