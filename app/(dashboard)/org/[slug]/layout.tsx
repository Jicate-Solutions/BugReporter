import { OrganizationProvider } from '@/hooks/organizations/use-organization-context';
import { OrganizationServerService } from '@/lib/services/organizations/server';
import { redirect } from 'next/navigation';
import { createClient } from '@/lib/supabase/server';
import { hasAppMemberships } from '@/lib/services/app-viewer/server';
import { AccessMessage, CONTACT_ADMIN } from '../../my-apps/_components/access-message';
import { AppSidebar } from '@/components/dashboard/app-sidebar';
import { DashboardHeader } from '@/components/dashboard/header';
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar';
import { getClientValueAccess } from '@/lib/client-value/access';

interface OrganizationLayoutProps {
  children: React.ReactNode;
  params: Promise<{
    slug: string;
  }>;
}

export default async function OrganizationLayout({
  children,
  params,
}: OrganizationLayoutProps) {
  const { slug } = await params;
  const currentOrg = await OrganizationServerService.getOrganizationBySlug(slug);

  if (!currentOrg) {
    // RLS hides an organization the caller does not belong to, so "missing"
    // and "no access" look the same here. Signed-out visitors are sent to
    // sign in by the proxy; a signed-in non-member gets an explicit message
    // instead of a bare 404 (CLAUDE.md rule 27), with a way to their own apps.
    const supabase = await createClient();
    const {
      data: { user }
    } = await supabase.auth.getUser();
    if (!user) redirect('/login');
    const hasApps = await hasAppMemberships(supabase, user.id);
    return (
      <AccessMessage
        title="You don't have access to this organization"
        body={`This organization does not exist, or you have not been added to it. ${CONTACT_ADMIN}`}
        links={hasApps ? [{ href: '/my-apps', label: 'Go to My apps' }] : []}
      />
    );
  }

  // The Client value link exists only for the Director (decided here, on the server).
  const showClientValue = (await getClientValueAccess(await createClient())).allowed;

  return (
    <OrganizationProvider slug={slug}>
      <SidebarProvider>
        <AppSidebar orgSlug={slug} orgName={currentOrg.name} showClientValue={showClientValue} />
        <SidebarInset className="flex flex-col h-screen overflow-hidden">
          <DashboardHeader />
          <div className="flex-1 overflow-y-auto">
            <div className="container mx-auto p-6 max-w-[1600px]">
              {children}
            </div>
          </div>
        </SidebarInset>
      </SidebarProvider>
    </OrganizationProvider>
  );
}
