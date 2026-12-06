import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { normalizePagination } from '../../common/utils/pagination.util';
import { PrismaService } from '../../database/prisma.service';
import type { Prisma, Service, User } from '../../generated/prisma/client';
import { AdminAuditService } from '../admin-audit/admin-audit.service';
import { CreateServiceDto, ServiceTranslationDto, UpdateServiceDto } from './dto/create-service.dto';
import { ListServicesQueryDto } from './dto/list-services-query.dto';
import { CreateServiceOptionDto, UpdateServiceOptionDto } from './dto/service-option.dto';
import { LocaleService } from '../localization/locale.service';
import type { TranslationDto } from '../localization/translation.dto';
import { ConfigService } from '@nestjs/config';
import { AppCacheService, CacheNamespace } from '../../infrastructure/redis/app-cache.service';
import { ObjectStorageDeletionService } from '../account-deletion/object-storage-deletion.service';
import { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import type { PlatformCurrencyContext } from '../platform-settings/platform-settings.types';

export interface ServiceResponse {
  id: string;
  name: string | null;
  description: string | null;
  scope: string[];
  tools: string[];
  icon: string;
  imageUrl: string;
  slug: string | null;
  category: string | null;
  isActive: boolean;
  sortOrder: number;
  resolvedLocale?: string;
  translationFallback?: boolean;
  translations?: ServiceTranslationRow[];
  rateLimits: { minimumHourlyRate: number; maximumHourlyRate: number; currency: string; symbol: string };
  outOfBoundsTaskers?: number;
}

interface TranslationRow {
  locale: string;
  name: string;
  description: string | null;
}

interface ServiceTranslationRow extends TranslationRow {
  scope: string[];
  tools: string[];
}

@Injectable()
export class ServicesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
    private readonly locales: LocaleService,
    private readonly cache: AppCacheService,
    private readonly config: ConfigService,
    private readonly storage: ObjectStorageDeletionService,
    private readonly platformSettings: PlatformSettingsService,
  ) {}

  async list(query: ListServicesQueryDto, locale: string) {
    return this.cache.getOrLoad(
      CacheNamespace.Services,
      { operation: 'list', locale, query },
      this.config.get<number>('cache.servicesTtlSeconds', 300),
      () => this.loadList(query, locale),
    );
  }

  private async loadList(query: ListServicesQueryDto, locale: string) {
    const { page, limit, offset } = normalizePagination(query.page, query.limit, 10);
    const search = query.search?.trim();
    const normalizedSearch = search ? this.locales.normalizeSearchText(search) : undefined;
    const where: Prisma.ServiceWhereInput = {
      isActive: true,
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' as const } },
              { description: { contains: search, mode: 'insensitive' as const } },
              {
                translations: {
                  some: {
                    locale: { in: [locale, this.locales.defaultLocale] },
                    OR: [
                      { normalizedName: { contains: normalizedSearch } },
                      { normalizedDescription: { contains: normalizedSearch } },
                    ],
                  },
                },
              },
            ],
          }
        : {}),
    };

    const [currency, totalItems, rows] = await Promise.all([
      this.platformSettings.currencyContext(),
      this.prisma.service.count({ where }),
      this.prisma.service.findMany({
        where,
        skip: offset,
        take: limit,
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        include: {
          translations: {
            where: { locale: { in: [locale, this.locales.defaultLocale] } },
          },
        },
      }),
    ]);

    return {
      items: rows.map((service) => this.serialize(service, locale, currency)),
      page,
      limit,
      totalItems,
      totalPages: Math.ceil(totalItems / limit),
    };
  }

  async get(serviceId: number, locale: string) {
    return this.cache.getOrLoad(
      CacheNamespace.Services,
      { operation: 'detail', serviceId, locale },
      this.config.get<number>('cache.servicesTtlSeconds', 300),
      () => this.loadOne(serviceId, locale),
    );
  }

  private async loadOne(serviceId: number, locale: string) {
    const service = await this.prisma.service.findFirst({
      where: { id: serviceId, isActive: true },
      include: {
        translations: {
          where: { locale: { in: [locale, this.locales.defaultLocale] } },
        },
        options: {
          where: { isActive: true },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          include: {
            translations: {
              where: { locale: { in: [locale, this.locales.defaultLocale] } },
            },
          },
        },
      },
    });
    if (!service) throw new NotFoundException('Active service not found');
    const currency = await this.platformSettings.currencyContext();
    return {
      ...this.serialize(service, locale, currency),
      options: service.options.map((option) => this.serializeOption(option, locale)),
    };
  }

  async create(actor: User, dto: CreateServiceDto): Promise<ServiceResponse> {
    const currency = await this.platformSettings.currencyContext();
    if (dto.minimumHourlyRate > dto.maximumHourlyRate) {
      throw new BadRequestException(
        'minimumHourlyRate must be less than or equal to maximumHourlyRate',
      );
    }
    const minHourlyRateUsd = this.platformSettings.convertPlatformAmountToUsd(
      dto.minimumHourlyRate,
      currency,
    );
    const maxHourlyRateUsd = this.platformSettings.convertPlatformAmountToUsd(
      dto.maximumHourlyRate,
      currency,
    );
    const translations = this.normalizeServiceTranslations(dto.translations);
    const baseSlug = this.slugify(dto.name);
    const service = await this.prisma.$transaction(async (transaction) => {
      await transaction.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtext(${`latache-service:${baseSlug}`}))
      `;
      const slug = await this.generateUniqueSlug(transaction, baseSlug);
      const now = new Date();
      const created = await transaction.service.create({
        data: {
          name: dto.name,
          description: dto.description,
          scope: this.normalizeBulletList(dto.scope),
          tools: this.normalizeBulletList(dto.tools),
          slug,
          icon: dto.icon,
          imageUrl: dto.imageUrl || null,
          category: dto.category ?? null,
          isActive: dto.isActive ?? true,
          sortOrder: dto.sortOrder ?? 0,
          minHourlyRateUsd: minHourlyRateUsd.toFixed(6),
          maxHourlyRateUsd: maxHourlyRateUsd.toFixed(6),
          createdAt: now,
          updatedAt: now,
        },
      });
      await this.upsertServiceTranslations(transaction, created.id, translations, {
        name: created.name ?? dto.name,
        description: created.description,
        scope: created.scope,
        tools: created.tools,
      });
      await this.audit.record(
        {
          actorId: actor.id,
          action: 'service_category_created',
          entityType: 'service',
          entityId: created.id,
          metadata: {
            slug: created.slug,
            name: created.name,
            minHourlyRateUsd,
            maxHourlyRateUsd,
          },
        },
        transaction,
      );
      return transaction.service.findUniqueOrThrow({
        where: { id: created.id },
        include: { translations: { orderBy: { locale: 'asc' } } },
      });
    });
    await this.invalidateServiceCaches();
    return this.serializeAdmin(service, currency);
  }

  async update(actor: User, serviceId: number, dto: UpdateServiceDto): Promise<ServiceResponse> {
    const service = await this.prisma.service.findUnique({ where: { id: serviceId } });
    if (!service) throw new NotFoundException('Service not found');
    const currency = await this.platformSettings.currencyContext();
    const minHourlyRateUsd =
      dto.minimumHourlyRate !== undefined
        ? this.platformSettings.convertPlatformAmountToUsd(dto.minimumHourlyRate, currency)
        : Number(service.minHourlyRateUsd);
    const maxHourlyRateUsd =
      dto.maximumHourlyRate !== undefined
        ? this.platformSettings.convertPlatformAmountToUsd(dto.maximumHourlyRate, currency)
        : Number(service.maxHourlyRateUsd);
    if (minHourlyRateUsd > maxHourlyRateUsd) {
      throw new BadRequestException(
        'minimumHourlyRate must be less than or equal to maximumHourlyRate',
      );
    }
    const translations = this.normalizeServiceTranslations(dto.translations);
    const english = translations.find(
      (translation) => translation.locale === this.locales.defaultLocale,
    );

    const updated = await this.prisma.$transaction(async (transaction) => {
      await transaction.$queryRaw`
        SELECT "id" FROM "Services" WHERE "id" = ${serviceId} FOR UPDATE
      `;

      const row = await transaction.service.update({
        where: { id: serviceId },
        data: {
          ...(dto.name !== undefined || english?.name !== undefined
            ? { name: dto.name ?? english?.name }
            : {}),
          ...(dto.description !== undefined || english?.description !== undefined
            ? { description: dto.description ?? english?.description }
            : {}),
          ...(dto.scope !== undefined || english?.scope !== undefined
            ? { scope: dto.scope !== undefined ? this.normalizeBulletList(dto.scope) : english?.scope }
            : {}),
          ...(dto.tools !== undefined || english?.tools !== undefined
            ? { tools: dto.tools !== undefined ? this.normalizeBulletList(dto.tools) : english?.tools }
            : {}),
          ...(dto.icon !== undefined ? { icon: dto.icon } : {}),
          ...(dto.imageUrl !== undefined ? { imageUrl: dto.imageUrl || null } : {}),
          ...(dto.category !== undefined ? { category: dto.category } : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
          ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
          ...(dto.minimumHourlyRate !== undefined
            ? { minHourlyRateUsd: minHourlyRateUsd.toFixed(6) }
            : {}),
          ...(dto.maximumHourlyRate !== undefined
            ? { maxHourlyRateUsd: maxHourlyRateUsd.toFixed(6) }
            : {}),
        },
      });
      await this.upsertServiceTranslations(transaction, serviceId, translations, {
        name: row.name ?? service.name ?? '',
        description: row.description,
        scope: row.scope,
        tools: row.tools,
      });
      await this.audit.record(
        {
          actorId: actor.id,
          action: 'service_category_updated',
          entityType: 'service',
          entityId: serviceId,
          metadata: { fields: Object.keys(dto), minHourlyRateUsd, maxHourlyRateUsd },
        },
        transaction,
      );
      return transaction.service.findUniqueOrThrow({
        where: { id: serviceId },
        include: { translations: { orderBy: { locale: 'asc' } } },
      });
    });
    await this.invalidateServiceCaches();

    let outOfBoundsTaskers: number | undefined;
    if (dto.minimumHourlyRate !== undefined || dto.maximumHourlyRate !== undefined) {
      outOfBoundsTaskers = await this.prisma.userService.count({
        where: {
          serviceId,
          OR: [
            { hourlyRate: { lt: minHourlyRateUsd } },
            { hourlyRate: { gt: maxHourlyRateUsd } },
          ],
        },
      });
    }
    return this.serializeAdmin(updated, currency, outOfBoundsTaskers);
  }

  async delete(actor: User, serviceId: number): Promise<{ deleted: true; id: string }> {
    const service = await this.prisma.service.findUnique({ where: { id: serviceId } });
    if (!service) throw new NotFoundException('Service not found');
    const bookings = await this.prisma.booking.count({ where: { serviceId } });
    if (bookings > 0) {
      throw new ConflictException({
        code: 'SERVICE_PURGE_BLOCKED',
        message: 'This service is referenced by booking history and cannot be permanently deleted.',
        bookingCount: bookings,
      });
    }
    // Soft-delete only: the row (and its slug) is kept permanently so the
    // slug stays reserved. Re-deleting an already-inactive service is a no-op
    // success rather than an error.
    if (service.isActive) {
      await this.prisma.$transaction(async (transaction) => {
        await transaction.service.update({ where: { id: serviceId }, data: { isActive: false } });
        await this.audit.record(
          {
            actorId: actor.id,
            action: 'service_category_deactivated',
            entityType: 'service',
            entityId: serviceId,
            metadata: { slug: service.slug },
          },
          transaction,
        );
      });
      await this.invalidateServiceCaches();
    }
    return { deleted: true, id: String(serviceId) };
  }

  async listOptions(serviceId: number, locale: string) {
    return this.cache.getOrLoad(
      CacheNamespace.Services,
      { operation: 'options', serviceId, locale },
      this.config.get<number>('cache.servicesTtlSeconds', 300),
      () => this.loadOptions(serviceId, locale),
    );
  }

  private async loadOptions(serviceId: number, locale: string) {
    const exists = await this.prisma.service.count({ where: { id: serviceId, isActive: true } });
    if (!exists) throw new NotFoundException('Active service not found');
    const rows = await this.prisma.serviceOption.findMany({
      where: { serviceId, isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        translations: {
          where: { locale: { in: [locale, this.locales.defaultLocale] } },
        },
      },
    });
    return rows.map((row) => this.serializeOption(row, locale));
  }

  async createOption(actor: User, serviceId: number, dto: CreateServiceOptionDto) {
    const service = await this.prisma.service.findUnique({ where: { id: serviceId } });
    if (!service) throw new NotFoundException('Service not found');
    const translations = this.normalizeTranslations(dto.translations);
    try {
      const result = await this.prisma.$transaction(async (transaction) => {
        const row = await transaction.serviceOption.create({
          data: {
            serviceId,
            name: dto.name,
            slug: dto.slug,
            description: dto.description ?? null,
            sortOrder: dto.sortOrder ?? 0,
          },
        });
        await this.upsertOptionTranslations(transaction, row.id, translations, {
          name: row.name,
          description: row.description,
        });
        await this.audit.record(
          {
            actorId: actor.id,
            action: 'service_option_created',
            entityType: 'service_option',
            entityId: row.id,
            metadata: { serviceId, slug: row.slug },
          },
          transaction,
        );
        const result = await transaction.serviceOption.findUniqueOrThrow({
          where: { id: row.id },
          include: { translations: { orderBy: { locale: 'asc' } } },
        });
        return this.serializeOptionAdmin(result);
      });
      await this.invalidateServiceCaches();
      return result;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'P2002') {
        throw new ConflictException('Service option slug already exists for this service');
      }
      throw error;
    }
  }

  async updateOption(
    actor: User,
    serviceId: number,
    optionId: number,
    dto: UpdateServiceOptionDto,
  ) {
    const option = await this.prisma.serviceOption.findFirst({
      where: { id: optionId, serviceId },
    });
    if (!option) throw new NotFoundException('Service option not found');
    const translations = this.normalizeTranslations(dto.translations);
    const english = translations.find(
      (translation) => translation.locale === this.locales.defaultLocale,
    );
    const result = await this.prisma.$transaction(async (transaction) => {
      const row = await transaction.serviceOption.update({
        where: { id: optionId },
        data: {
          ...(dto.name !== undefined || english?.name !== undefined
            ? { name: dto.name ?? english?.name }
            : {}),
          ...(dto.description !== undefined || english?.description !== undefined
            ? { description: dto.description ?? english?.description }
            : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
          ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
        },
      });
      await this.upsertOptionTranslations(transaction, optionId, translations, {
        name: row.name,
        description: row.description,
      });
      await this.audit.record(
        {
          actorId: actor.id,
          action: 'service_option_updated',
          entityType: 'service_option',
          entityId: optionId,
          metadata: { serviceId, fields: Object.keys(dto) },
        },
        transaction,
      );
      const result = await transaction.serviceOption.findUniqueOrThrow({
        where: { id: optionId },
        include: { translations: { orderBy: { locale: 'asc' } } },
      });
      return this.serializeOptionAdmin(result);
    });
    await this.invalidateServiceCaches();
    return result;
  }

  async deleteOption(
    actor: User,
    serviceId: number,
    optionId: number,
  ): Promise<{ deleted: true; id: string }> {
    const option = await this.prisma.serviceOption.findFirst({
      where: { id: optionId, serviceId },
    });
    if (!option) throw new NotFoundException('Service option not found');
    const bookings = await this.prisma.booking.count({ where: { serviceOptionId: optionId } });
    if (bookings > 0) {
      throw new ConflictException({
        code: 'SERVICE_OPTION_PURGE_BLOCKED',
        message:
          'This service option is referenced by booking history and cannot be permanently deleted.',
        bookingCount: bookings,
      });
    }
    await this.prisma.$transaction(async (transaction) => {
      await transaction.serviceOption.delete({ where: { id: optionId } });
      await this.audit.record(
        {
          actorId: actor.id,
          action: 'service_option_permanently_deleted',
          entityType: 'service_option',
          entityId: optionId,
          metadata: { serviceId, slug: option.slug, irreversible: true },
        },
        transaction,
      );
    });
    await this.invalidateServiceCaches();
    return { deleted: true, id: String(optionId) };
  }

  private async invalidateServiceCaches(): Promise<void> {
    await Promise.all([
      this.cache.invalidate(CacheNamespace.Services),
      this.cache.invalidate(CacheNamespace.AdminAnalytics),
      this.cache.invalidate(CacheNamespace.ManagedContent),
    ]);
  }

  private serializeOption(
    option: {
      id: number;
      serviceId: number;
      name: string;
      slug: string;
      description: string | null;
      isActive: boolean;
      sortOrder: number;
      translations?: TranslationRow[];
    },
    locale: string,
  ) {
    const selected = this.locales.selectTranslation(option.translations ?? [], locale);
    return {
      id: String(option.id),
      serviceId: String(option.serviceId),
      name: selected.translation?.name ?? option.name,
      slug: option.slug,
      description: selected.translation?.description ?? option.description,
      isActive: option.isActive,
      sortOrder: option.sortOrder,
      resolvedLocale: selected.translation ? selected.resolvedLocale : 'canonical',
      translationFallback: selected.translation ? selected.fallback : true,
    };
  }

  private serialize(
    service: Service & { translations?: ServiceTranslationRow[] },
    locale: string,
    currency: PlatformCurrencyContext,
  ): ServiceResponse {
    const selected = this.locales.selectTranslation(service.translations ?? [], locale);
    return {
      id: service.id.toString(),
      name: selected.translation?.name ?? service.name,
      description: selected.translation?.description ?? service.description,
      scope: selected.translation?.scope ?? service.scope,
      tools: selected.translation?.tools ?? service.tools,
      icon: service.icon ?? '',
      imageUrl: service.imageUrl ?? '',
      slug: service.slug,
      category: service.category,
      isActive: service.isActive,
      sortOrder: service.sortOrder,
      rateLimits: this.rateLimits(service, currency),
      resolvedLocale: selected.translation ? selected.resolvedLocale : 'canonical',
      translationFallback: selected.translation ? selected.fallback : true,
    };
  }

  private serializeAdmin(
    service: Service & { translations: ServiceTranslationRow[] },
    currency: PlatformCurrencyContext,
    outOfBoundsTaskers?: number,
  ): ServiceResponse {
    return {
      id: service.id.toString(),
      name: service.name,
      description: service.description,
      scope: service.scope,
      tools: service.tools,
      icon: service.icon ?? '',
      imageUrl: service.imageUrl ?? '',
      slug: service.slug,
      category: service.category,
      isActive: service.isActive,
      sortOrder: service.sortOrder,
      rateLimits: this.rateLimits(service, currency),
      translations: service.translations.map((translation) => ({ ...translation })),
      ...(outOfBoundsTaskers !== undefined ? { outOfBoundsTaskers } : {}),
    };
  }

  private rateLimits(service: Service, currency: PlatformCurrencyContext) {
    return {
      minimumHourlyRate: this.platformSettings.convertUsdAmount(
        Number(service.minHourlyRateUsd),
        currency,
      ),
      maximumHourlyRate: this.platformSettings.convertUsdAmount(
        Number(service.maxHourlyRateUsd),
        currency,
      ),
      currency: currency.code,
      symbol: currency.symbol,
    };
  }

  private serializeOptionAdmin(option: {
    id: number;
    serviceId: number;
    name: string;
    slug: string;
    description: string | null;
    isActive: boolean;
    sortOrder: number;
    translations: TranslationRow[];
  }) {
    return {
      id: String(option.id),
      serviceId: String(option.serviceId),
      name: option.name,
      slug: option.slug,
      description: option.description,
      isActive: option.isActive,
      sortOrder: option.sortOrder,
      translations: option.translations.map((translation) => ({ ...translation })),
    };
  }

  private normalizeTranslations(translations: TranslationDto[] | undefined): TranslationRow[] {
    const normalized = (translations ?? []).map((translation) => ({
      locale: this.locales.requireSupported(translation.locale),
      name: translation.name.trim(),
      description: translation.description?.trim() ?? null,
    }));
    const locales = normalized.map((translation) => translation.locale);
    if (new Set(locales).size !== locales.length) {
      throw new BadRequestException({
        code: 'DUPLICATE_TRANSLATION_LOCALE',
        message: 'Each locale may appear only once in translations',
      });
    }
    return normalized;
  }

  private normalizeServiceTranslations(
    translations: ServiceTranslationDto[] | undefined,
  ): ServiceTranslationRow[] {
    const normalized = (translations ?? []).map((translation) => ({
      locale: this.locales.requireSupported(translation.locale),
      name: translation.name.trim(),
      description: translation.description?.trim() ?? null,
      scope: this.normalizeBulletList(translation.scope),
      tools: this.normalizeBulletList(translation.tools),
    }));
    const locales = normalized.map((translation) => translation.locale);
    if (new Set(locales).size !== locales.length) {
      throw new BadRequestException({
        code: 'DUPLICATE_TRANSLATION_LOCALE',
        message: 'Each locale may appear only once in translations',
      });
    }
    return normalized;
  }

  private normalizeBulletList(values: string[] | undefined): string[] {
    return (values ?? []).map((value) => value.trim()).filter((value) => value.length > 0);
  }

  private slugify(name: string): string {
    const slug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return slug || 'service';
  }

  private async generateUniqueSlug(
    transaction: Prisma.TransactionClient,
    baseSlug: string,
  ): Promise<string> {
    let slug = baseSlug;
    let attempt = 2;
    // Collisions are rare (distinct names rarely share a slugified form) so a
    // small disambiguator loop under the advisory lock is sufficient.
    while (
      await transaction.service.findFirst({
        where: { slug: { equals: slug, mode: 'insensitive' } },
      })
    ) {
      slug = `${baseSlug}-${attempt}`;
      attempt += 1;
    }
    return slug;
  }

  private async upsertServiceTranslations(
    transaction: Prisma.TransactionClient,
    serviceId: number,
    translations: ServiceTranslationRow[],
    canonical: { name: string; description: string | null; scope: string[]; tools: string[] },
  ): Promise<void> {
    const byLocale = new Map(translations.map((translation) => [translation.locale, translation]));
    byLocale.set(this.locales.defaultLocale, {
      locale: this.locales.defaultLocale,
      name: canonical.name,
      description: canonical.description,
      scope: canonical.scope,
      tools: canonical.tools,
    });
    for (const translation of byLocale.values()) {
      const data = {
        name: translation.name,
        description: translation.description,
        scope: translation.scope,
        tools: translation.tools,
        normalizedName: this.locales.normalizeSearchText(translation.name),
        normalizedDescription: translation.description
          ? this.locales.normalizeSearchText(translation.description)
          : null,
      };
      await transaction.serviceTranslation.upsert({
        where: { serviceId_locale: { serviceId, locale: translation.locale } },
        create: { serviceId, locale: translation.locale, ...data },
        update: data,
      });
    }
  }

  private async upsertOptionTranslations(
    transaction: Prisma.TransactionClient,
    serviceOptionId: number,
    translations: TranslationRow[],
    canonical: { name: string; description: string | null },
  ): Promise<void> {
    const byLocale = new Map(translations.map((translation) => [translation.locale, translation]));
    byLocale.set(this.locales.defaultLocale, {
      locale: this.locales.defaultLocale,
      name: canonical.name,
      description: canonical.description,
    });
    for (const translation of byLocale.values()) {
      const data = {
        name: translation.name,
        description: translation.description,
        normalizedName: this.locales.normalizeSearchText(translation.name),
        normalizedDescription: translation.description
          ? this.locales.normalizeSearchText(translation.description)
          : null,
      };
      await transaction.serviceOptionTranslation.upsert({
        where: {
          serviceOptionId_locale: { serviceOptionId, locale: translation.locale },
        },
        create: { serviceOptionId, locale: translation.locale, ...data },
        update: data,
      });
    }
  }
}
