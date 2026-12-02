import { Module } from '@nestjs/common';
import { MailModule } from '../../common/mail/mail.module';
import { WhatsAppNotifyModule } from '../../common/whatsapp/whatsapp-notify.module';
import { InvoicesModule } from '../invoices/invoices.module';
import { PaystackService } from './paystack.service';
import { PublicStoreController } from './public-store.controller';
import { StoreCatalogService } from './store-catalog.service';
import { StoreCheckoutService } from './store-checkout.service';
import { StoreOrderNotifyService } from './store-order-notify.service';

@Module({
  imports: [InvoicesModule, MailModule, WhatsAppNotifyModule],
  controllers: [PublicStoreController],
  providers: [
    StoreCatalogService,
    StoreCheckoutService,
    StoreOrderNotifyService,
    PaystackService,
  ],
  exports: [StoreCatalogService, StoreCheckoutService, PaystackService],
})
export class StoreModule {}
