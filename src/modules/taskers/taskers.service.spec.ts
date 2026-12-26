import { BadRequestException } from '@nestjs/common';
import { TaskersService } from './taskers.service';
import type { TaskersRepository } from './taskers.repository';
import type { ReviewsService } from '../reviews/reviews.service';
import type { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import type { UploadsService } from '../uploads/uploads.service';
import type { PrismaService } from '../../database/prisma.service';
import type { AdminAlertsService } from '../admin-alerts/admin-alerts.service';

const currency = { code: 'USD', symbol: '$', market: 'US' };

function buildService(listResult: unknown) {
  const repository = {
    list: jest.fn().mockResolvedValue(
      listResult ?? { items: [], page: 1, limit: 9, totalItems: 0, totalPages: 0 },
    ),
  } as unknown as TaskersRepository;
  const platformSettings = {
    serviceRadiusPolicy: jest.fn().mockResolvedValue({ enforcementEnabled: false }),
    currencyContext: jest.fn().mockResolvedValue(currency),
    taskerFinancePolicy: jest.fn().mockResolvedValue({ signupDepositEnabled: false, signupDepositAmount: 0 }),
    convertPlatformAmountToUsd: jest.fn((value: number) => value),
    convertUsdAmount: jest.fn((value: number) => value),
    listedServiceFeePercents: jest.fn(async (ids: number[]) => new Map(ids.map((id) => [id, 15]))),
  } as unknown as PlatformSettingsService;
  const service = new TaskersService(
    {} as PrismaService,
    repository,
    {} as ReviewsService,
    platformSettings,
    {} as UploadsService,
    { raise: jest.fn() } as unknown as AdminAlertsService,
  );
  return { service, repository };
}

function buildSubmitService(
  profile: { status: string; reapplyCount: number; rejectedAt: Date | null } | null,
  onboardingStatus = 'not_started',
) {
  const user = {
    id: 7,
    firstName: 'Sara',
    lastName: 'Tasker',
    email: 'sara@example.com',
    roles: ['tasker'],
    role: 'tasker',
    onboardingStatus,
  };
  const transaction = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 7 }]),
    user: { findUnique: jest.fn().mockResolvedValue(user), update: jest.fn() },
    userAvailability: { findMany: jest.fn().mockResolvedValue([]), deleteMany: jest.fn(), createMany: jest.fn() },
    booking: { findMany: jest.fn().mockResolvedValue([]) },
    userService: { deleteMany: jest.fn(), createMany: jest.fn() },
    taskerProfile: { findUnique: jest.fn().mockResolvedValue(profile), upsert: jest.fn() },
  };
  const prisma = {
    $transaction: jest.fn((callback: (tx: typeof transaction) => unknown) => callback(transaction)),
  } as unknown as PrismaService;
  const repository = {
    findServicesBySlugs: jest.fn().mockResolvedValue([
      { id: 1, slug: 'cleaning', minHourlyRateUsd: 5, maxHourlyRateUsd: 100 },
    ]),
  } as unknown as TaskersRepository;
  const platformSettings = {
    currencyContext: jest.fn().mockResolvedValue(currency),
    convertPlatformAmountToUsd: jest.fn((value: number) => value),
    convertUsdAmount: jest.fn((value: number) => value),
    listedServiceFeePercents: jest.fn(async (ids: number[]) => new Map(ids.map((id) => [id, 15]))),
  } as unknown as PlatformSettingsService;
  const alerts = { raise: jest.fn() } as unknown as AdminAlertsService;
  const service = new TaskersService(prisma, repository, {} as ReviewsService, platformSettings, {} as UploadsService, alerts);
  const dto = {
    services: [{ slug: 'cleaning', hourlyRate: 20 }],
    availability: [],
    yearsOfExperience: 2,
    bio: 'bio',
    identity: { idType: 'national_id' },
    serviceArea: { label: 'Casablanca', lat: 33.5, lng: -7.5, radiusKm: 10 },
  };
  return { service, alerts, user, dto };
}

describe('TaskersService.submitOnboarding admin alerts', () => {
  it('raises a resubmission alert when a rejected Tasker sends the application again', async () => {
    const { service, alerts, user, dto } = buildSubmitService(
      { status: 'rejected', reapplyCount: 1, rejectedAt: new Date() },
      'rejected',
    );
    await service.submitOnboarding(user as never, dto as never);
    expect(alerts.raise).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'tasker.application_resubmitted',
        title: 'Resubmitted after rejection: Sara Tasker',
        link: '/admin/tasker-management/review/7',
        entityId: '7',
      }),
    );
    expect((alerts.raise as jest.Mock).mock.calls[0][0].body).toContain('resubmission #2');
  });

  it('raises a new-application alert on a first submission', async () => {
    const { service, alerts, user, dto } = buildSubmitService(null);
    await service.submitOnboarding(user as never, dto as never);
    expect(alerts.raise).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'tasker.application_submitted' }),
    );
  });

  it('does not alert again when a pending Tasker edits an application already in the queue', async () => {
    const { service, alerts, user, dto } = buildSubmitService(
      { status: 'pending_approval', reapplyCount: 0, rejectedAt: null },
      'pending_review',
    );
    await service.submitOnboarding(user as never, dto as never);
    expect(alerts.raise).not.toHaveBeenCalled();
  });
});

describe('TaskersService.list location precedence', () => {
  it('uses incoming lat/lng even when a saved location is also available', async () => {
    const { service, repository } = buildService(undefined);
    await service.list({ lat: 1, lng: 2 } as never, 'en', { lat: 33.5731, lng: -7.5898 });
    expect(repository.list).toHaveBeenCalledWith(
      expect.objectContaining({ lat: 1, lng: 2 }),
      'en',
      false,
    );
  });

  it('falls back to the saved location when the request has no lat/lng', async () => {
    const { service, repository } = buildService(undefined);
    await service.list({} as never, 'en', { lat: 33.5731, lng: -7.5898 });
    expect(repository.list).toHaveBeenCalledWith(
      expect.objectContaining({ lat: 33.5731, lng: -7.5898 }),
      'en',
      false,
    );
  });

  it('performs plain discovery with no location filtering when neither incoming nor saved coordinates exist', async () => {
    const { service, repository } = buildService(undefined);
    await service.list({} as never, 'en', null);
    const passedQuery = (repository.list as jest.Mock).mock.calls[0][0];
    expect(passedQuery.lat).toBeUndefined();
    expect(passedQuery.lng).toBeUndefined();
  });

  it('never substitutes the saved location when only one of lat/lng was sent, leaving the pair-mismatch validation to reject it', async () => {
    const { service, repository } = buildService(undefined);
    (repository.list as jest.Mock).mockRejectedValue(new Error('LAT_LNG_PAIR_REQUIRED'));
    await expect(
      service.list({ lat: 1 } as never, 'en', { lat: 33.5731, lng: -7.5898 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    const passedQuery = (repository.list as jest.Mock).mock.calls[0][0];
    expect(passedQuery.lat).toBe(1);
    expect(passedQuery.lng).toBeUndefined();
  });
});
