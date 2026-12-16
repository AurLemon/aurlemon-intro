import {
	mapOwnerAccount,
	ownerLogins,
	ownerIdentitySelect,
	resolveOwnerChanges,
	type FriendLinkOwnerPayload,
} from './friend-link-owner.service'
import { getFriendLinkCoverSummaries } from '~/server/services/friend-link-cover.service'
import { FriendLinkApplicationStatus, Prisma } from '~/generated/prisma/client'
import prisma from '~/lib/prisma'
import {
	DOMAIN_EVENT_NAMES,
	insertDomainEvent,
} from '~/server/utils/domain-events'
import {
	SOCIAL_EVENT_NAMES,
	socialEventBus,
} from '~/server/utils/social-events'
import { getLegacySnapshot } from '~/server/utils/user-auth'
import type {
	AdminFriendLinkListItem,
	AuthUser,
	FriendLinkApplicationItem,
	FriendLinkApplicant,
	OAuthProviderName,
	FriendLinkItem,
} from '~/shared/types/social'

let cleanupExpiredFriendLinkApplicationsInFlight: Promise<void> | null = null
const FRIEND_LINK_APPLICATION_EXPIRES_IN_DAYS = 30

interface FriendLinkPayload extends FriendLinkOwnerPayload {
	name: string
	url: string
	desc: string
	imageBase64?: string | null
	autoUpdateIcon?: boolean
	iconUpdatedAt?: Date | null
	iconAttemptedAt?: Date | null
}

const isUniqueConstraintError = (error: unknown): boolean =>
	error instanceof Prisma.PrismaClientKnownRequestError &&
	error.code === 'P2002'

const resolveFriendLinkImage = (imageBase64?: string | null): string => {
	const value = imageBase64?.trim() || ''
	// Previous versions stored generated letter tiles. Let UAvatar render those
	// missing-image cases without rewriting stored uploads or the database.
	if (value.startsWith('data:image/svg+xml;utf8,')) {
		try {
			if (
				decodeURIComponent(
					value.slice('data:image/svg+xml;utf8,'.length),
				).startsWith(
					'<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96" role="img" aria-label=',
				)
			)
				return ''
		} catch {
			/* Preserve unrelated legacy image values. */
		}
	}
	return value
}

const mapApplication = (item: {
	id: string
	name: string
	url: string
	desc: string
	note: string | null
	imageBase64: string
	autoUpdateIcon: boolean
	applicantGithubLogin: string
	status: FriendLinkApplicationStatus
	expiresAt: Date
	approvedAt: Date | null
	approvedByGithubLogin: string | null
	createdAt: Date
	applicant?: { username: string } | null
	approvedBy?: { username: string } | null
}): FriendLinkApplicationItem => ({
	id: item.id,
	name: item.name,
	url: item.url,
	desc: item.desc,
	note: item.note,
	imageBase64: resolveFriendLinkImage(item.imageBase64),
	autoUpdateIcon: item.autoUpdateIcon,
	applicantUsername: item.applicant?.username ?? item.applicantGithubLogin,
	status: item.status,
	expiresAt: item.expiresAt.toISOString(),
	approvedAt: item.approvedAt?.toISOString() ?? null,
	approvedByUsername: item.approvedBy?.username ?? item.approvedByGithubLogin,
	createdAt: item.createdAt.toISOString(),
})

export const cleanupExpiredFriendLinkApplications = async (): Promise<void> => {
	if (cleanupExpiredFriendLinkApplicationsInFlight) {
		await cleanupExpiredFriendLinkApplicationsInFlight
		return
	}

	cleanupExpiredFriendLinkApplicationsInFlight = (async () => {
		const now = new Date()
		const expiredPending = await prisma.friendLinkApplication.findMany({
			where: {
				status: FriendLinkApplicationStatus.pending,
				expiresAt: {
					lte: now,
				},
			},
			select: {
				id: true,
			},
		})

		if (expiredPending.length === 0) {
			return
		}

		const expiredIds = await prisma.$transaction(async (tx) => {
			const ids: string[] = []
			for (const item of expiredPending) {
				const updated = await tx.friendLinkApplication.updateMany({
					where: {
						id: item.id,
						status: FriendLinkApplicationStatus.pending,
						expiresAt: { lte: now },
					},
					data: { status: FriendLinkApplicationStatus.expired },
				})
				if (updated.count !== 1) continue
				await insertDomainEvent(
					tx,
					DOMAIN_EVENT_NAMES.FRIEND_LINK_APPLICATION_EXPIRED,
					item.id,
					{ applicationId: item.id },
				)
				ids.push(item.id)
			}
			return ids
		})

		for (const applicationId of expiredIds) {
			socialEventBus.emit(SOCIAL_EVENT_NAMES.FRIEND_LINK_APPLICATION_EXPIRED, {
				applicationId,
				expiredAt: now.toISOString(),
			})
		}
	})().finally(() => {
		cleanupExpiredFriendLinkApplicationsInFlight = null
	})

	await cleanupExpiredFriendLinkApplicationsInFlight
}

export const listActiveFriendLinks = async (): Promise<FriendLinkItem[]> => {
	await cleanupExpiredFriendLinkApplications()

	const items = await prisma.friendLink.findMany({
		include: { owner: { select: ownerIdentitySelect } },
		where: {
			isActive: true,
		},
		orderBy: {
			createdAt: 'desc',
		},
	})

	const covers = await getFriendLinkCoverSummaries(items)

	return items.map((item) => ({
		id: item.id,
		name: item.name,
		url: item.url,
		desc: item.desc,
		icon: resolveFriendLinkImage(item.imageBase64),
		iconRounded: item.iconRounded,
		ownerAccount: mapOwnerAccount(item),
		coverUrl: covers.get(item.id)?.url ?? null,
		mobileCoverUrl: covers.get(item.id)?.mobileUrl ?? null,
		source: 'database',
	}))
}

export const submitFriendLinkApplication = async (
	currentUser: AuthUser,
	payload: {
		name: string
		url: string
		desc: string
		note?: string | null
		autoUpdateIcon?: boolean
		imageBase64?: string | null
	},
): Promise<void> => {
	await cleanupExpiredFriendLinkApplications()

	const [existingLink, existingPending] = await Promise.all([
		prisma.friendLink.findUnique({
			where: {
				url: payload.url,
			},
			select: {
				id: true,
			},
		}),
		prisma.friendLinkApplication.findFirst({
			where: {
				url: payload.url,
				status: FriendLinkApplicationStatus.pending,
			},
			select: {
				id: true,
			},
		}),
	])

	if (existingLink) {
		throw createError({
			statusCode: 409,
			statusMessage: 'FRIEND_LINK_ALREADY_EXISTS',
		})
	}

	if (existingPending) {
		throw createError({
			statusCode: 409,
			statusMessage: 'FRIEND_LINK_APPLICATION_PENDING',
		})
	}

	const legacyLogin = getLegacySnapshot(currentUser).legacyLogin
	const application = await prisma
		.$transaction(async (tx) => {
			const created = await tx.friendLinkApplication.create({
				data: {
					name: payload.name,
					url: payload.url,
					desc: payload.desc,
					note: payload.note?.trim() || null,
					imageBase64: resolveFriendLinkImage(payload.imageBase64),
					autoUpdateIcon: payload.autoUpdateIcon,
					applicantGithubLogin: legacyLogin,
					applicantUserId: currentUser.id,
					expiresAt: new Date(
						Date.now() +
							1000 * 60 * 60 * 24 * FRIEND_LINK_APPLICATION_EXPIRES_IN_DAYS,
					),
				},
			})
			await insertDomainEvent(
				tx,
				DOMAIN_EVENT_NAMES.FRIEND_LINK_APPLICATION_SUBMITTED,
				created.id,
				{
					applicationId: created.id,
					applicantUserId: currentUser.id,
				},
			)
			return created
		})
		.catch((error: unknown) => {
			if (isUniqueConstraintError(error)) {
				throw createError({
					statusCode: 409,
					statusMessage: 'FRIEND_LINK_APPLICATION_PENDING',
				})
			}
			throw error
		})

	socialEventBus.emit(SOCIAL_EVENT_NAMES.FRIEND_LINK_APPLICATION_SUBMITTED, {
		applicationId: application.id,
		applicantUserId: currentUser.id,
		applicantUsername: currentUser.username,
		name: application.name,
		url: application.url,
		desc: application.desc,
		imageBase64: application.imageBase64,
		expiresAt: application.expiresAt.toISOString(),
		createdAt: application.createdAt.toISOString(),
	})
}

export const listPendingFriendLinkApplications = async (): Promise<
	FriendLinkApplicationItem[]
> => {
	await cleanupExpiredFriendLinkApplications()

	const items = await prisma.friendLinkApplication.findMany({
		where: {
			status: FriendLinkApplicationStatus.pending,
		},
		orderBy: {
			createdAt: 'asc',
		},
		include: { applicant: true, approvedBy: true },
	})

	return items.map(mapApplication)
}

const applicantSelect = {
	username: true,
	displayName: true,
	identities: {
		select: {
			provider: true,
			providerUsername: true,
			providerDisplayName: true,
			avatarUrl: true,
		},
	},
} satisfies Prisma.UserSelect

interface ApplicantSource {
	username: string
	displayName: string
	identities: { provider: OAuthProviderName }[]
}

const mapApplicant = (
	user: ApplicantSource | null,
	legacyUsername: string,
): FriendLinkApplicant => ({
	username: user?.username ?? legacyUsername,
	displayName: user?.displayName ?? legacyUsername,
	providers: user?.identities.map(({ provider }) => provider) ?? [],
})

export const listAdminFriendLinkItems = async (): Promise<
	AdminFriendLinkListItem[]
> => {
	await cleanupExpiredFriendLinkApplications()
	const applicationInclude = {
		applicant: { select: applicantSelect },
		approvedBy: { select: { username: true } },
	} satisfies Prisma.FriendLinkApplicationInclude
	const [activeLinks, pendingApplications] = await Promise.all([
		prisma.friendLink.findMany({
			where: { isActive: true },
			orderBy: { createdAt: 'desc' },
			include: {
				owner: { select: ownerIdentitySelect },
				sourceApplication: { include: applicationInclude },
				createdBy: { select: applicantSelect },
			},
		}),
		prisma.friendLinkApplication.findMany({
			where: { status: FriendLinkApplicationStatus.pending },
			orderBy: { createdAt: 'desc' },
			include: applicationInclude,
		}),
	])
	const items: AdminFriendLinkListItem[] = [
		...pendingApplications.map((item): AdminFriendLinkListItem => ({
			id: item.id,
			type: 'pending-application',
			autoUpdateIcon: item.autoUpdateIcon,
			...ownerLogins({ owner: item.applicant }),
			origin: 'application',
			name: item.name,
			url: item.url,
			desc: item.desc,
			imageBase64: resolveFriendLinkImage(item.imageBase64),
			createdAt: item.createdAt.toISOString(),
			applicantUsername: item.applicant?.username ?? item.applicantGithubLogin,
			applicant: mapApplicant(item.applicant, item.applicantGithubLogin),
			application: mapApplication(item),
		})),
		...activeLinks.map((item): AdminFriendLinkListItem => ({
			id: item.id,
			type: 'friend-link',
			...ownerLogins(item),
			origin:
				item.origin === 'APPLICATION'
					? 'application'
					: item.origin === 'MANUAL'
						? 'manual'
						: 'unknown',
			name: item.name,
			url: item.url,
			desc: item.desc,
			imageBase64: resolveFriendLinkImage(item.imageBase64),
			iconRounded: item.iconRounded,
			autoUpdateIcon: item.autoUpdateIcon,
			iconUpdatedAt: item.iconUpdatedAt?.toISOString() ?? null,
			createdAt: item.createdAt.toISOString(),
			applicantUsername:
				item.origin === 'APPLICATION'
					? (item.createdBy?.username ?? item.createdByGithubLogin)
					: null,
			applicant:
				item.origin === 'APPLICATION'
					? mapApplicant(
							item.sourceApplication?.applicant ?? item.createdBy,
							item.createdByGithubLogin,
						)
					: null,
			application: item.sourceApplication
				? mapApplication(item.sourceApplication)
				: null,
		})),
	]
	return items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
}

export const approveFriendLinkApplication = async (
	applicationId: string,
	currentUser: AuthUser,
	payload?: FriendLinkPayload,
): Promise<void> => {
	await cleanupExpiredFriendLinkApplications()
	const ownerSource = await prisma.friendLinkApplication.findUnique({
		where: { id: applicationId },
		select: { applicant: { select: ownerIdentitySelect } },
	})
	const ownerChanges = await resolveOwnerChanges(payload ?? {}, {
		owner: ownerSource?.applicant,
	})
	const approvedAt = new Date()
	const legacyLogin = getLegacySnapshot(currentUser).legacyLogin
	await prisma.$transaction(async (tx) => {
		const pending = await tx.friendLinkApplication.findFirst({
			where: {
				id: applicationId,
				status: FriendLinkApplicationStatus.pending,
				expiresAt: { gt: approvedAt },
			},
		})
		if (!pending) {
			throw createError({
				statusCode: 404,
				statusMessage: 'FRIEND_LINK_APPLICATION_NOT_FOUND',
			})
		}
		const next = {
			autoUpdateIcon: payload?.autoUpdateIcon ?? pending.autoUpdateIcon,
			name: payload?.name ?? pending.name,
			url: payload?.url ?? pending.url,
			desc: payload?.desc ?? pending.desc,
			imageBase64: resolveFriendLinkImage(
				payload?.imageBase64 ?? pending.imageBase64,
			),
		}
		const [existingLink, existingPending] = await Promise.all([
			tx.friendLink.findUnique({
				where: { url: next.url },
				select: { id: true },
			}),
			tx.friendLinkApplication.findFirst({
				where: {
					url: next.url,
					status: FriendLinkApplicationStatus.pending,
					id: { not: pending.id },
				},
				select: { id: true },
			}),
		])
		if (existingLink) {
			throw createError({
				statusCode: 409,
				statusMessage: 'FRIEND_LINK_ALREADY_EXISTS',
			})
		}
		if (existingPending) {
			throw createError({
				statusCode: 409,
				statusMessage: 'FRIEND_LINK_APPLICATION_PENDING',
			})
		}
		const approved = await tx.friendLinkApplication.updateMany({
			where: {
				id: pending.id,
				status: FriendLinkApplicationStatus.pending,
			},
			data: {
				status: FriendLinkApplicationStatus.approved,
				approvedAt,
				approvedByGithubLogin: legacyLogin,
				approvedByUserId: currentUser.id,
			},
		})
		if (approved.count !== 1) {
			throw createError({
				statusCode: 404,
				statusMessage: 'FRIEND_LINK_APPLICATION_NOT_FOUND',
			})
		}
		await tx.friendLink.create({
			data: {
				...next,
				origin: 'APPLICATION',
				ownerUserId: pending.applicantUserId,
				...ownerChanges,
				sourceApplicationId: pending.id,
				createdByGithubLogin: pending.applicantGithubLogin,
				approvedByGithubLogin: legacyLogin,
				createdByUserId: pending.applicantUserId,
				approvedByUserId: currentUser.id,
			},
		})
		await insertDomainEvent(
			tx,
			DOMAIN_EVENT_NAMES.FRIEND_LINK_APPLICATION_APPROVED,
			pending.id,
			{
				applicationId: pending.id,
				approvedByUserId: currentUser.id,
			},
		)
	})

	socialEventBus.emit(SOCIAL_EVENT_NAMES.FRIEND_LINK_APPLICATION_APPROVED, {
		applicationId,
		approvedByUserId: currentUser.id,
		approvedByUsername: currentUser.username,
		approvedAt: approvedAt.toISOString(),
	})
}

export const rejectFriendLinkApplicationByAdmin = async (
	applicationId: string,
	currentUser: AuthUser,
): Promise<void> => {
	await cleanupExpiredFriendLinkApplications()
	const rejected = await prisma.friendLinkApplication.updateMany({
		where: {
			id: applicationId,
			status: FriendLinkApplicationStatus.pending,
			expiresAt: { gt: new Date() },
		},
		data: { status: FriendLinkApplicationStatus.rejected },
	})

	if (rejected.count !== 1) {
		throw createError({
			statusCode: 404,
			statusMessage: 'FRIEND_LINK_APPLICATION_NOT_FOUND',
		})
	}

	socialEventBus.emit(SOCIAL_EVENT_NAMES.FRIEND_LINK_APPLICATION_REJECTED, {
		applicationId,
		rejectedByUserId: currentUser.id,
		rejectedByUsername: currentUser.username,
		rejectedAt: new Date().toISOString(),
	})
}

export const createFriendLinkDirectly = async (
	currentUser: AuthUser,
	payload: FriendLinkPayload & { iconRounded?: boolean },
): Promise<void> => {
	const existingLink = await prisma.friendLink.findUnique({
		where: {
			url: payload.url,
		},
		select: {
			id: true,
		},
	})

	if (existingLink) {
		throw createError({
			statusCode: 409,
			statusMessage: 'FRIEND_LINK_ALREADY_EXISTS',
		})
	}

	const ownerChanges = await resolveOwnerChanges(payload)
	const legacyLogin = getLegacySnapshot(currentUser).legacyLogin
	const friendLink = await prisma.$transaction(async (tx) => {
		const created = await tx.friendLink.create({
			data: {
				origin: 'MANUAL',
				...ownerChanges,
				name: payload.name,
				url: payload.url,
				desc: payload.desc,
				imageBase64: resolveFriendLinkImage(payload.imageBase64),
				autoUpdateIcon: payload.autoUpdateIcon,
				iconUpdatedAt: payload.iconUpdatedAt,
				iconAttemptedAt: payload.iconAttemptedAt,
				createdByGithubLogin: legacyLogin,
				approvedByGithubLogin: legacyLogin,
				createdByUserId: currentUser.id,
				approvedByUserId: currentUser.id,
			},
		})
		await insertDomainEvent(
			tx,
			DOMAIN_EVENT_NAMES.FRIEND_LINK_CREATED,
			created.id,
			{ friendLinkId: created.id, createdByUserId: currentUser.id },
		)
		return created
	})

	socialEventBus.emit(SOCIAL_EVENT_NAMES.FRIEND_LINK_CREATED, {
		friendLinkId: friendLink.id,
		name: friendLink.name,
		url: friendLink.url,
		desc: friendLink.desc,
		imageBase64: friendLink.imageBase64,
		createdByUserId: currentUser.id,
		createdByUsername: currentUser.username,
		createdAt: friendLink.createdAt.toISOString(),
	})
}

export const updateFriendLinkByAdmin = async (
	friendLinkId: string,
	currentUser: AuthUser,
	payload: FriendLinkPayload & { iconRounded?: boolean },
): Promise<void> => {
	const current = await prisma.friendLink.findUnique({
		where: {
			id: friendLinkId,
		},
		select: {
			id: true,
			url: true,
			name: true,
			imageBase64: true,
			ownerGithubLogin: true,
			ownerLinuxDoUsername: true,
			owner: { select: ownerIdentitySelect },
		},
	})

	if (!current) {
		throw createError({
			statusCode: 404,
			statusMessage: 'FRIEND_LINK_NOT_FOUND',
		})
	}

	const ownerChanges = await resolveOwnerChanges(payload, current)
	const updated = await prisma.$transaction(async (tx) => {
		const result = await tx.friendLink.update({
			where: { id: friendLinkId },
			data: {
				iconRounded: payload.iconRounded,
				autoUpdateIcon: payload.autoUpdateIcon,
				...ownerChanges,
				name: payload.name,
				url: payload.url,
				desc: payload.desc,
				...(payload.url !== current.url
					? {
							iconAttemptedAt: null,
							iconUpdatedAt: null,
							desktopCoverImage: null,
							mobileCoverImage: null,
							desktopCoverAt: null,
							mobileCoverAt: null,
						}
					: {}),
				imageBase64: resolveFriendLinkImage(
					payload.imageBase64 ?? current.imageBase64,
				),
			},
		})
		await insertDomainEvent(
			tx,
			DOMAIN_EVENT_NAMES.FRIEND_LINK_UPDATED,
			friendLinkId,
			{ friendLinkId, updatedByUserId: currentUser.id },
		)
		return result
	})

	socialEventBus.emit(SOCIAL_EVENT_NAMES.FRIEND_LINK_UPDATED, {
		friendLinkId: updated.id,
		name: updated.name,
		url: updated.url,
		desc: updated.desc,
		imageBase64: updated.imageBase64,
		updatedByUserId: currentUser.id,
		updatedByUsername: currentUser.username,
		updatedAt: updated.updatedAt.toISOString(),
	})
}

export const deleteFriendLinkByAdmin = async (
	friendLinkId: string,
	currentUser: AuthUser,
): Promise<void> => {
	const current = await prisma.friendLink.findUnique({
		where: {
			id: friendLinkId,
		},
		select: {
			id: true,
		},
	})

	if (!current) {
		throw createError({
			statusCode: 404,
			statusMessage: 'FRIEND_LINK_NOT_FOUND',
		})
	}

	await prisma.$transaction(async (tx) => {
		await tx.friendLink.delete({ where: { id: friendLinkId } })
		await tx.externalDataSnapshot.deleteMany({
			where: { cacheKey: `friend-link-cover:${friendLinkId}` },
		})
		await insertDomainEvent(
			tx,
			DOMAIN_EVENT_NAMES.FRIEND_LINK_DELETED,
			friendLinkId,
			{ friendLinkId, deletedByUserId: currentUser.id },
		)
	})

	socialEventBus.emit(SOCIAL_EVENT_NAMES.FRIEND_LINK_DELETED, {
		friendLinkId,
		deletedByUserId: currentUser.id,
		deletedByUsername: currentUser.username,
		deletedAt: new Date().toISOString(),
	})
}

export const updateFriendLinkAutoIcon = async (
	id: string,
	autoUpdateIcon: boolean,
): Promise<void> => {
	const result = await prisma.friendLink.updateMany({
		where: { id, isActive: true },
		data: { autoUpdateIcon },
	})
	if (!result.count)
		throw createError({
			statusCode: 404,
			statusMessage: 'FRIEND_LINK_NOT_FOUND',
		})
}
